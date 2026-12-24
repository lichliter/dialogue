import asyncio
from contextlib import contextmanager
import struct
import time

from fastapi.testclient import TestClient
import numpy as np
import pytest
from starlette.websockets import WebSocketDisconnect

from dialogue import service
from dialogue.segments import RATE, Phrase, Phrases
from dialogue.sentences import Line, Word

from .test_segments import Script, sound


class NoProcess:
    """Stands in for the process that holds the models."""
    def __init__(self, *_):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


@pytest.fixture
def calls(monkeypatch):
    seen = []

    def caption(phrase, language, prior, left, earlier, spare):
        seen.append(dict(language=language, prior=dict(prior), earlier=list(earlier), left=left, spare=spare))
        n = len(seen)
        return "fr", [(Line(f"ligne {n}", .5, 1.), f"line {n}")], .4 if phrase.cut else 0., {"fr": -.1, "en": -9.}

    async def directly(_, work, *args):
        return work(*args)
    monkeypatch.setattr(service, "caption", caption)
    monkeypatch.setattr(service, "load_models", lambda: None)
    monkeypatch.setattr(service, "in_worker", directly)
    monkeypatch.setattr(service.mp, "get_context", lambda _: type("Context", (), {"Pool": NoProcess}))
    monkeypatch.setattr(service, "Phrases", lambda: Phrases(Script()))
    return seen


@contextmanager
def connect(origin=service.EXTENSION):
    with TestClient(service.app).websocket_connect("/subtitles", headers={"origin": origin}) as ws:
        yield ws
        # Hang up as a browser does, and let the session notice.
        ws.close()
        deadline = time.monotonic() + 2
        while service.busy.locked() and time.monotonic() < deadline:
            time.sleep(.01)
        assert not service.busy.locked()


def play(ws, samples, epoch=0, clock=None):
    clock = time.time() * 1000 if clock is None else clock
    for i in range(0, len(samples), 512):
        pcm = (samples[i:i + 512] * 32767).astype("<i2").tobytes()
        ws.send_bytes(struct.pack("<IId", epoch, i, clock + i / RATE * 1000) + pcm)


def start(ws, language=None):
    ws.send_json({"language": language})
    assert [ws.receive_json()["type"] for _ in range(2)] == ["loading", "ready"]


def test_only_the_extension_may_connect(calls):
    for origin in ("https://example.com", "chrome-extension://" + "a" * 32):
        with pytest.raises(WebSocketDisconnect), connect(origin) as ws:
            ws.receive_json()


@pytest.mark.parametrize("settings", ({"language": "xx"}, {"language": 3}, [], "fr"))
def test_unknown_settings_are_refused(calls, settings):
    with connect() as ws:
        ws.send_json(settings)
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_json()
    assert closed.value.code == 1008


def test_a_phrase_becomes_a_subtitle_with_its_times(calls):
    with connect() as ws:
        start(ws)
        play(ws, sound((1, 0), (2, .9), (1, 0)), clock=1_000_000)
        line = ws.receive_json()
    assert (line["type"], line["source"], line["translated"], line["language"]) == ("subtitle", "ligne 1", "line 1", "fr")
    begins = 1 - .32
    assert line["start"] / RATE == pytest.approx(begins + .5, abs=.05)
    assert line["end"] / RATE == pytest.approx(begins + 1, abs=.05)
    # When the viewer heard its last word.
    assert line["clock"] == pytest.approx(1_000_000 + (begins + 1) * 1000, abs=50)
    assert calls[0]["language"] is None


def test_what_came_before_helps_with_the_next_line(calls):
    with connect() as ws:
        start(ws, "fr")
        play(ws, sound((1, .9), (1, 0), (1, .9), (1, 0)))
        assert [ws.receive_json()["id"] for _ in range(2)] == [1, 2]
    assert calls[0]["earlier"] == [] and calls[0]["prior"] == {}
    assert calls[1]["earlier"] == [("ligne 1", "line 1")]
    assert calls[1]["prior"]["en"] == -3 and calls[1]["language"] == "fr"


def test_what_waits_at_a_cut_goes_to_the_next_line(calls):
    with connect() as ws:
        start(ws)
        play(ws, sound((8, .9), (1, 0), (1, .9), (1, 0)))
        for _ in range(3):
            ws.receive_json()
    # Six seconds in, the first phrase is cut. The second one ends at a pause.
    assert [call["left"] for call in calls] == [0, .4, 0]


def test_a_jump_starts_over(calls):
    with connect() as ws:
        start(ws)
        play(ws, sound((1, .9), (1, 0)))
        assert ws.receive_json()["epoch"] == 0
        ws.send_json({"reset": 1})
        play(ws, sound((1, .9), (1, 0)), epoch=1)
        line = ws.receive_json()
    assert line["epoch"] == 1 and line["start"] < 2 * RATE
    assert calls[1]["earlier"] == [] and calls[1]["prior"] == {}


@pytest.mark.parametrize("packet", (b"short", struct.pack("<IId", 0, 512, 0) + b"\0" * 1024, struct.pack("<IId", 1, 0, 0) + b"\0" * 1024,
                                    struct.pack("<IId", 0, 0, np.nan) + b"\0" * 1024))
def test_missing_sound_ends_the_session(calls, packet):
    with connect() as ws:
        start(ws)
        ws.send_bytes(packet)
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_json()
    assert closed.value.code == 1008


class Socket:
    def __init__(self):
        self.events = []

    async def send_json(self, event):
        self.events.append(event["type"])


@pytest.mark.parametrize("spare,expected", [
    (20, [("Hello.", 0.), ("Two two two.", .5)]), (5, [("Hello.", 0.), ("Two two two.", .5)]), (-1, [("Hello. Two two two.", 0.)])])
def test_every_sentence_is_translated_after_the_one_before(monkeypatch, spare, expected):
    words = [Word("Hello.", 0, .4), Word(" Two", .5, 1), Word(" two", 2, 3), Word(" two.", 4, 5)]
    ears = lambda *_: ("fr", words)
    ears.evidence = {"fr": -.1}
    asked = []
    monkeypatch.setattr(service, "_ears", ears)
    monkeypatch.setattr(service, "_english", lambda text, earlier: asked.append((text, list(earlier))) or text.lower())
    phrase = Phrase(0, 6 * RATE, np.zeros(6 * RATE, np.float32), np.empty(0, np.float32))
    language, shown, left, _ = service.caption(phrase, None, {}, 0., [("Zéro.", "Zero.")], spare)
    assert (language, left) == ("fr", 0) and [(line.text, line.start) for line, _ in shown] == expected
    assert asked[0][1] == [("Zéro.", "Zero.")]
    assert len(asked) == 1 or asked[1][1] == [("Zéro.", "Zero."), ("Hello.", "hello.")]


async def test_reading_ahead_may_queue_much_more(calls):
    socket, now = Socket(), time.monotonic()
    session = service.Session(socket)
    for i in range(20):
        await session.put(0, now + 20 + i, 0, None)
    assert session.queue.qsize() == 20 and socket.events == []
    for _ in range(5):
        await session.put(0, now - 1, 0, None)
    assert socket.events == ["skipped"] * 5


async def test_a_line_that_is_long_over_is_left_out(calls):
    socket, now = Socket(), time.monotonic()
    session = service.Session(socket)
    phrase = Phrase(0, RATE, np.zeros(RATE, np.float32), np.empty(0, np.float32))
    await session.put(0, now - service.LATE - 1, 0, phrase)
    await session.put(0, now, 0, phrase)
    task = asyncio.create_task(session.subtitle(None))
    await asyncio.sleep(.05)
    task.cancel()
    assert socket.events == ["skipped", "subtitle"] and len(calls) == 1
