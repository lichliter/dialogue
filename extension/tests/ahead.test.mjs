import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const js = await readFile(new URL("../unpacked/ahead.js", import.meta.url), "utf8");
const context = vm.createContext({
  document: {querySelectorAll: () => []}, setInterval() {}, performance,
  chrome: {runtime: {id: "x", onMessage: {addListener() {}}}}
});
vm.runInContext(js, context);
const {pace, arrange, visible, Resampler} = context.dialogueAhead;

test("the copy catches up at double speed, keeps pace, and waits while the film is paused", () => {
  // The viewer watches at normal speed for two minutes, then pauses.
  let lead = -.5, speed = 0;
  const speeds = [];
  for (let t = 0; t < 180; t += .2) {
    const moving = t < 120 ? 1 : 0;
    speed = pace(lead, speed);
    speeds.push(speed);
    lead += (speed - moving) * .2;
  }
  assert.deepEqual([...new Set(speeds.slice(0, 120))], [2]);
  assert(speeds.slice(140, 600).every(s => s === 1), "one change of speed while watching");
  assert.equal(speeds.at(-1), 0);
  assert(lead > 29 && lead < 31);
});

const cue = (id, from, to, translated = "Rain.") => ({id, source: "Pluie.", translated, from, to});

test("subtitles appear with their words and stay long enough to read", () => {
  const long = "I have wanted to tell you this for a very long time, but I never found the words.";
  let cues = [];
  for (const c of [cue(1, 10, 10.5), cue(2, 20, 22, long), cue(3, 40, 41)]) cues = arrange(cues, c, 0);
  const at = t => visible(cues, t).current?.id;
  assert.equal(at(9.9), undefined);
  assert.equal(at(10), 1);
  assert.equal(at(11.2), 1, "a short word gets 1.3 seconds");
  assert.equal(at(11.4), undefined);
  assert.equal(at(25), 2, "a long line outlasts its sound");
  assert.equal(at(26.5), undefined);
  assert.equal(at(41.4), 3);
});

test("a quick reply keeps the line before it", () => {
  const cues = arrange(arrange([], cue(1, 10, 11, "Do you want to go home?"), 0), cue(2, 11.2, 11.6, "No."), 0);
  assert.deepEqual([visible(cues, 11.3).prior?.id, visible(cues, 11.3).current.id], [1, 2]);
  assert.equal(visible(cues, 12.3).prior, undefined);
});

test("short gaps don't blink, and a late subtitle still gets its reading time", () => {
  let cues = arrange(arrange([], cue(1, 10, 11), 0), cue(2, 11.8, 12.4), 0);
  assert.equal(visible(cues, 11.7).current.id, 1);
  cues = arrange([], cue(1, 10, 11), 12.5);
  assert.equal(visible(cues, 12.5).current.id, 1);
  assert.equal(visible(cues, 13.7).current.id, 1);
  assert.equal(visible(cues, 13.9).current, undefined);
  assert.deepEqual([...arrange([], cue(1, 10, 11), 15.5)], [], "far too late");
});

test("both speeds give the same 16 kHz sound", () => {
  const tone = (hz, rate, n) => Float32Array.from({length: n}, (_, i) => Math.sin(2 * Math.PI * hz * i / rate));
  const level = x => Math.sqrt(x.slice(200).reduce((sum, v) => sum + v * v, 0) / (x.length - 200));
  const run = (resampler, x) => {
    const parts = [];
    for (let i = 0; i < x.length; i += 320) parts.push(...resampler.push(x.slice(i, i + 320)));
    return parts;
  };
  const speech = run(new Resampler(2), tone(3000, 32000, 32000));
  assert(Math.abs(speech.length - 16000) < 40);
  assert(Math.abs(level(speech) - Math.SQRT1_2) < .01);
  // A tone above 8 kHz must not come back as a lower one.
  assert(level(run(new Resampler(2), tone(11000, 32000, 32000))) < .01);
  const same = tone(3000, 16000, 640);
  assert.equal(new Resampler(1).push(same), same);
});
