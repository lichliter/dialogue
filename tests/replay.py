"""Play a 16 kHz mono sound file to the running service and print its subtitles.
python -m tests.replay FILE.wav [LANGUAGE]"""
import asyncio
import json
import struct
import sys
import time
import wave

import numpy as np
from websockets.asyncio.client import connect

from dialogue.service import EXTENSION


async def main(path, language=None):
    with wave.open(path) as f:
        assert (f.getframerate(), f.getnchannels(), f.getsampwidth()) == (16000, 1, 2), "16 kHz mono, 16 bits"
        sound = np.frombuffer(f.readframes(f.getnframes()), "<i2")
    sound = np.concatenate((sound, np.zeros(32000, "<i2")))
    async with connect("ws://127.0.0.1:9474/subtitles", additional_headers={"Origin": EXTENSION}) as ws:
        await ws.send(json.dumps({"language": language}))
        begun = time.time()
        while json.loads(await ws.recv())["type"] != "ready":
            pass
        print(f"Models ready in {time.time() - begun:.1f} s")
        begun, delays = time.time(), []

        async def show():
            async for message in ws:
                line = json.loads(message)
                if line["type"] == "subtitle":
                    delays.append(time.time() - line["clock"] / 1000)
                    print(f"{line['start'] / 16000:7.2f}  +{delays[-1]:.1f} s  {line['language']}  "
                          f"{line['source']}\n{'':20}{line['translated']}")
                else:
                    print(line["type"])
        reader = asyncio.create_task(show())
        for i in range(0, len(sound), 512):
            await asyncio.sleep(max(0, begun + (i + 512) / 16000 - time.time()))
            await ws.send(struct.pack("<IId", 0, i, (begun + i / 16000) * 1000) + sound[i:i + 512].tobytes())
        await asyncio.sleep(3)
        reader.cancel()
        print(f"{len(delays)} lines, shown {np.median(delays):.1f} s after they end (median)")


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
