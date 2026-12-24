import assert from "node:assert/strict";
import test from "node:test";
import {defaults, languages, settings} from "../unpacked/shared.js";
import {pcmPacket} from "../unpacked/pcm.js";

test("stored settings are checked, and anything odd becomes the default", () => {
  assert.deepEqual(settings(), defaults);
  assert.deepEqual(settings({language: "xx", mode: "karaoke", size: "big", position: null, background: undefined}), defaults);
  assert.equal(settings({language: "toString"}).language, "auto");
  assert.deepEqual(settings({language: "ko", mode: "both", size: "99", position: 1, background: 0}),
    {language: "ko", mode: "both", size: 52, position: 2, background: 0});
  assert.equal(Object.keys(languages).length, 15, "14 languages, and one entry to detect them");
});

test("a packet says where its sound belongs", () => {
  const view = new DataView(pcmPacket(3, 1024, 1700000000000.5, Int16Array.of(1, -2)));
  assert.deepEqual([view.getUint32(0, true), view.getUint32(4, true), view.getFloat64(8, true)], [3, 1024, 1700000000000.5]);
  assert.deepEqual([view.getInt16(16, true), view.getInt16(18, true), view.byteLength], [1, -2, 20]);
});
