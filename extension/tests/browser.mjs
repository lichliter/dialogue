// The whole extension in Chrome, with a stand-in for the local service.
import assert from "node:assert/strict";
import {once} from "node:events";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {chromium} from "playwright";
import {WebSocketServer} from "ws";
import {origin, popupEvaluator} from "./toolbar.mjs";

const here = name => fileURLToPath(new URL(name, import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "dialogue-"));
const extension = join(temp, "extension");

function wave(hz, seconds, rate = 48000) {
  const data = Buffer.alloc(44 + 2 * rate * seconds);
  data.write("RIFF"); data.writeUInt32LE(data.length - 8, 4); data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(rate, 24); data.writeUInt32LE(2 * rate, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(data.length - 44, 40);
  for (let i = 0; i < rate * seconds; i++) data.writeInt16LE(Math.round(1000 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + 2 * i);
  return data;
}
const clip = wave(440, 20);
// Ten seconds of film, forty times over. The tone rises by 100 Hz every second and then starts again.
const segment = await readFile(here("tone.mpegts"));
const list = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:10", "#EXT-X-PLAYLIST-TYPE:VOD",
  ...Array(40).fill("#EXTINF:10.0,\ntone\n#EXT-X-DISCONTINUITY"), "#EXT-X-ENDLIST"].join("\n");
const page = src => `<!doctype html><title>Page</title><body style="margin:0"><video controls loop width="640" height="360" src="${src}"></video>`;
const answers = {
  "/clip": ["text/html", page("/clip.wav")], "/film": ["text/html", page("/list.m3u8")], "/clip.wav": ["audio/wav", clip],
  "/list.m3u8": ["application/vnd.apple.mpegurl", list], "/tone": ["video/mp2t", segment]
};
const http = createServer((req, res) => {
  const [type, body] = answers[req.url] ?? ["text/plain", ""];
  res.writeHead(body ? 200 : 404, {"Content-Type": type, "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store"}).end(body);
});
const service = new WebSocketServer({server: http, path: "/subtitles"});
let socket, settings, epoch, offset, failure, packets = [], count = 0;
service.on("connection", (ws, req) => {
  socket = ws; settings = undefined; epoch = offset = 0; packets = [];
  ws.on("message", (raw, binary) => {
    try {
      if (!settings) {
        assert.equal(req.headers.origin, origin);
        settings = JSON.parse(raw);
        for (const type of ["loading", "ready"]) ws.send(JSON.stringify({type, epoch: 0}));
      } else if (!binary) {
        assert.deepEqual(JSON.parse(raw), {reset: ++epoch});
        offset = 0;
      } else {
        assert.deepEqual([raw.readUInt32LE(0), raw.readUInt32LE(4)], [epoch, offset]);
        const samples = (raw.length - 16) / 2;
        packets.push({epoch, offset, samples, due: raw.readDoubleLE(8), hz: tone(raw)});
        offset += samples;
      }
    } catch (error) { failure ??= error; }
  });
});
function tone(raw) {
  let first, last, crossings = -1;
  for (let i = 18; i < raw.length; i += 2) {
    if (raw.readInt16LE(i - 2) <= 0 && raw.readInt16LE(i) > 0) { first ??= i; last = i; crossings++; }
  }
  return crossings > 0 ? crossings * 32000 / (last - first) : 0;
}
async function until(check, label, ms = 15000) {
  const deadline = Date.now() + ms;
  do {
    if (failure) throw failure;
    const value = await check();
    if (value) return value;
    await delay(60);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}
const last = () => packets.at(-1);
const early = () => packets.length ? last().due - Date.now() : 0;
function say(translated, packet = last(), extra = {}) {
  socket.send(JSON.stringify({type: "subtitle", epoch, id: ++count, clock: packet.due, language: "fr", source: "Ligne " + count,
    translated, start: packet.offset, end: packet.offset + 16000, ...extra}));
}
let context;
try {
  http.listen(0);
  await once(http, "listening");
  const port = http.address().port, root = `http://localhost:${port}`;
  await cp(here("../unpacked"), extension, {recursive: true});
  for (const file of ["manifest.json", "offscreen.js"]) {
    const path = join(extension, file);
    await writeFile(path, (await readFile(path, "utf8")).replaceAll("127.0.0.1:9474", "127.0.0.1:" + port));
  }
  context = await chromium.launchPersistentContext(join(temp, "profile"), {
    headless: true, channel: "chromium", viewport: {width: 960, height: 540}, ignoreDefaultArgs: ["--mute-audio"],
    args: ["--load-extension=" + extension, "--disable-extensions-except=" + extension, "--disable-audio-output",
      "--enable-unsafe-extension-debugging"]
  });
  const tab = context.pages()[0], video = tab.locator("video");
  const now = () => video.evaluate(v => v.currentTime);
  const shown = () => tab.locator("div[popover]:popover-open").count();
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const active = async () => (await worker.evaluate(() => chrome.storage.session.get(null))).active;
  const cdp = await context.browser().newBrowserCDPSession();
  const dom = await context.newCDPSession(tab);
  /** What the closed shadow root holds, through the test-only debugger. */
  const words = async () => JSON.stringify((await dom.send("DOM.getDocument", {depth: -1, pierce: true})).root);
  async function play() {
    await video.click({position: {x: 300, y: 150}});
    await until(() => video.evaluate(v => !v.paused && v.currentTime > 0 || (void v.play(), false)), "playback");
  }

  await tab.goto(root + "/clip");
  await play();
  const {targetId} = (await cdp.send("Target.getTargets", {filter: [{type: "tab"}]})).targetInfos[0];
  let popup = await popupEvaluator(cdp, targetId, until);
  const text = id => popup(`document.querySelector("#${id}")?.textContent`);
  await until(async () => await text("phase") === "Off", "the popup");
  assert.equal(await popup('document.querySelectorAll("#language option").length'), 15);
  await popup('document.querySelector("#toggle").click()');
  // Chrome takes a moment to start recording, so the first packets can be silent.
  await until(() => packets.slice(-5).length === 5 && packets.slice(-5).every(p => Math.abs(p.hz - 440) < 40), "the tab's own tone");
  assert.deepEqual(settings, {language: null});
  assert(packets.every(p => p.samples === 512));
  assert(Math.abs(early()) < 1500, "the clock says when it was heard");
  assert.equal(await until(async () => await text("phase") === "Listening" && text("phase"), "phase"), "Listening");
  say("Good evening");
  await until(shown, "a subtitle");
  assert((await words()).includes("Good evening") && !(await words()).includes("Ligne 1"));
  assert.match(await until(async () => /behind/.test(await text("status")) && text("status"), "status"), /^French · \d+\.\d s behind$/);
  await popup('const mode = document.querySelector("#mode"); mode.value = "both"; mode.dispatchEvent(new Event("change"))');
  await until(async () => (await words()).includes("Ligne 1"), "the original line");
  // Full screen needs a click on the page, and the open popup would swallow it.
  await popup("setTimeout(() => window.close(), 0)");
  await tab.bringToFront();
  await video.evaluate(v => v.addEventListener("click", () => v.requestFullscreen(), {once: true}));
  await video.click({position: {x: 30, y: 30}});
  await until(async () => await tab.evaluate(() => Boolean(document.fullscreenElement)) && await shown(), "subtitles in full screen");
  await tab.evaluate(() => document.exitFullscreen());
  await video.evaluate(v => v.play());
  popup = await popupEvaluator(cdp, targetId, until);
  console.log("Listened to a tab and showed its subtitles, in full screen too");

  let before = epoch;
  await video.evaluate(v => { v.currentTime = 12; });
  await until(() => epoch === before + 1 && last().epoch === epoch && last().offset > 4000, "a fresh start after a jump");
  assert.equal(await shown(), 0);
  before = epoch;
  await tab.reload();
  await play();
  await until(() => epoch > before && last().epoch === epoch && last().offset > 4000 && last().hz > 400, "sound after a reload");
  await until(async () => (await active())?.documentId, "the page's new overlay");
  await delay(300);
  say("Still here");
  await until(shown, "a subtitle after a reload");
  console.log("Started over after a jump and a reload");

  await tab.goto(root + "/film");
  await play();
  await until(async () => (await active())?.ahead && last()?.samples === 4096, "reading ahead");
  // Start early in one of the ten-second pieces, so that the next few seconds stay inside it.
  await video.evaluate(v => { v.currentTime = 42; });
  await until(() => last().epoch === epoch && last().samples === 4096 && early() > 5000, "a lead of five seconds");
  // The clock of each packet says when the viewer will hear it. The film's rising tone must agree.
  const packet = last(), film = await now() + (packet.due - Date.now()) / 1000;
  const middle = (film + packet.samples / 32000) % 10, second = (packet.hz - 400) / 100 + .5;
  assert(Math.min(Math.abs(middle - second), 10 - Math.abs(middle - second)) < .8, `film ${middle}, tone ${second}`);
  say("On time", packet);
  await delay(400);
  assert.equal(await shown(), 0, "a subtitle waits for its moment");
  await until(shown, "a subtitle");
  assert(Math.abs(await now() - film) < .35, "it appears as its line starts");
  assert.equal(await text("phase"), "Reading ahead");
  assert.match(await text("status"), /^French · ready \d+ s early$/);
  before = epoch;
  await video.evaluate(v => { v.currentTime -= 3; v.playbackRate = 1.25; });
  await delay(600);
  assert.equal(epoch, before, "a short jump and another speed need no new start");
  await video.evaluate(v => { v.currentTime = 200; });
  await until(() => epoch > before && last().epoch === epoch && early() > 1000, "reading on after a long jump");
  console.log("Read a film ahead, with every subtitle on time");

  await video.evaluate(v => { v.src = "/clip.wav"; void v.play(); });
  await until(async () => (await active())?.ahead === false && last()?.samples === 512 && last().hz > 400, "the tab's sound without a film");
  await popup('document.querySelector("#toggle").click()');
  await until(async () => !await active() && await text("phase") === "Off", "stop");
  assert.equal(await tab.evaluate(() => document.querySelectorAll("div[popover]").length), 0);
  service.close();
  for (const client of service.clients) client.terminate();
  http.close();
  http.closeAllConnections();
  await popup('document.querySelector("#toggle").click()');
  await until(async () => /Start the local service first/.test(await text("note")), "a hint when the service is off");
  console.log("Went back to the tab's sound, stopped, and said what to do without the service");
} finally {
  await context?.close();
  service.close();
  http.close();
  await rm(temp, {recursive: true, force: true});
}
