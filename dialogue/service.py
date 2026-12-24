"""The local service: sound comes in over a WebSocket on this Mac, subtitles go back."""
import asyncio
from collections import deque
from contextlib import suppress
import json
import logging
import multiprocessing as mp
import struct
import time

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
import numpy as np

from .models import HEARING, LANGUAGES, folder, translator
from .segments import RATE, Phrases
from .sentences import lines

# The browser sets this header itself, so no other page or extension can use the service.
EXTENSION = "chrome-extension://lcmiidahgegoegibgkhnhbjjbicfljfi"
HEADER = struct.Struct("<IId")  # Epoch, first sample, and the time at which the viewer hears it.
WAITING = 3    # Phrases that may queue while the viewer already hears them.
AHEAD = 64     # Phrases that may queue when the film is read ahead.
LATE = 6       # Seconds after which a line isn't worth showing any more.
EARLY = 13     # Seconds. With that much time, a whole phrase can wait for the end of its sentence.

app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
busy = asyncio.Lock()
_ears = _english = None


def load_models():
    """Runs in a process of its own, which goes away with the session and frees its memory."""
    global _ears, _english
    import mlx.core as mx

    from .english import English
    from .vendor.cohere import Cohere

    mx.set_cache_limit(512 << 20)
    _ears = Cohere(folder(HEARING), LANGUAGES)
    _english = English(folder(translator()))
    _ears(np.zeros(RATE, np.float32))
    _english("Bonjour.")


def caption(phrase, language, prior, left, earlier, spare):
    """The subtitles for one phrase with some seconds to spare until the viewer hears its end."""
    language, words = _ears(phrase.audio, phrase.before, language, prior, left)
    found, left = lines(words, len(phrase.audio) / RATE, cut=phrase.cut, patience=6.5 if spare > EARLY else 3.,
                        apart=spare > 0)
    shown = []
    for line in found:
        english = line.text if language == "en" else _english(line.text, earlier)
        if english:
            shown.append((line, english))
            earlier = [*earlier, (line.text, english)][-2:]
    return language, shown, left, _ears.evidence


def guarded(work, *args):
    """Some exceptions can't travel between processes, and would leave the session hanging."""
    try:
        return work(*args)
    except Exception as error:
        raise RuntimeError(f"{type(error).__name__}: {error}") from error


async def in_worker(pool, work, *args):
    loop = asyncio.get_running_loop()
    result = loop.create_future()

    def finish(value):
        if not result.done():
            (result.set_exception if isinstance(value, Exception) else result.set_result)(value)

    def done(value):
        loop.call_soon_threadsafe(finish, value)
    pool.apply_async(guarded, (work, *args), callback=done, error_callback=done)
    return await asyncio.wait_for(result, 90)


class Session:
    def __init__(self, ws, language=None):
        self.ws = ws
        self.language = language  # None means that the model decides.
        self.phrases = Phrases()
        self.queue = asyncio.Queue()
        self.epoch = self.received = self.count = 0

    async def send(self, kind, **event):
        await self.ws.send_json(dict(type=kind, epoch=self.epoch, **event))

    async def receive(self):
        while True:
            message = await self.ws.receive()
            if message["type"] == "websocket.disconnect":
                return
            if message.get("text") is not None:
                # The viewer jumped to another place, and everything before that is void.
                if json.loads(message["text"]) != {"reset": self.epoch + 1}:
                    raise ValueError("Invalid reset")
                self.epoch += 1
                self.received = 0
                self.phrases.reset()
                while not self.queue.empty():
                    self.queue.get_nowait()
                continue
            raw = message["bytes"]
            if not HEADER.size < len(raw) <= 8300 or len(raw) % 2:
                raise ValueError("Invalid packet")
            epoch, offset, clock = HEADER.unpack_from(raw)
            if (epoch, offset) != (self.epoch, self.received) or not np.isfinite(clock):
                raise ValueError("Sound is missing")
            sound = np.frombuffer(raw, "<i2", offset=HEADER.size).astype(np.float32) / 32768
            self.received += len(sound)
            for phrase in self.phrases.feed(sound):
                heard = clock + (phrase.end - offset) / RATE * 1000
                # A film that is read ahead reaches the viewer later. Its clock lies in the future.
                early = max(0., heard / 1000 - time.time())
                due = time.monotonic() + (early or (phrase.end - self.received) / RATE)
                await self.put(epoch, due, heard, phrase)

    async def put(self, epoch, due, heard, phrase):
        limit = AHEAD if due > time.monotonic() else WAITING
        if self.queue.qsize() >= limit:
            self.queue.get_nowait()
            await self.send("skipped")
        self.queue.put_nowait((epoch, due, heard, phrase))

    async def subtitle(self, pool):
        epoch = None
        while True:
            item = await self.queue.get()
            if item[0] != epoch:
                epoch, prior, earlier, last, left = item[0], {}, deque(maxlen=2), None, 0.
            _, due, heard, phrase = item
            if last != phrase.start:
                left = 0.
            if time.monotonic() - due > LATE:
                await self.send("skipped")
                continue
            language, shown, left, evidence = await in_worker(
                pool, caption, phrase, self.language, prior, left,
                [pair for when, pair in earlier if due - when < 20], due - time.monotonic())
            last = phrase.start + len(phrase.audio)
            if epoch != self.epoch or not shown:
                continue
            # Short phrases are ambiguous, so remember what the last ones sounded like.
            prior = {k: (prior.get(k, 0) + max(-6., v)) / 2 for k, v in evidence.items()}
            for line, english in shown:
                earlier.append((due, (line.text, english)))
                self.count += 1
                start, end = (phrase.start + round(second * RATE) for second in (line.start, line.end))
                await self.send("subtitle", id=self.count, clock=heard + (end - phrase.end) / RATE * 1000,
                                language=language, source=line.text, translated=english, start=start, end=end)

    async def run(self):
        await self.send("loading")
        with mp.get_context("spawn").Pool(1) as pool:
            async def work():
                await in_worker(pool, load_models)
                await self.send("ready")
                await self.subtitle(pool)
            # Reading from the start also notices a tab that closes while the models load.
            tasks = [asyncio.create_task(self.receive()), asyncio.create_task(work())]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)


@app.websocket("/subtitles")
async def subtitles(ws: WebSocket):
    if ws.headers.get("origin") != EXTENSION:
        await ws.close(1008)
        return
    await ws.accept()
    try:
        settings = await asyncio.wait_for(ws.receive_json(), 4)
        language = settings.get("language") if isinstance(settings, dict) else ""
        if language not in (None, *LANGUAGES):
            await ws.close(1008, "Unknown language")
        elif busy.locked():
            await ws.close(1013, "Another tab has subtitles on")
        else:
            async with busy:
                await Session(ws, language).run()
    except WebSocketDisconnect:
        pass
    except (ValueError, KeyError, TypeError, asyncio.TimeoutError):
        with suppress(RuntimeError, OSError):
            await ws.close(1008, "Invalid stream")
    except Exception as error:
        logging.getLogger("uvicorn.error").exception("Subtitles failed: %s", type(error).__name__)
        with suppress(RuntimeError, OSError):
            await ws.close(1011, "Subtitles failed")
