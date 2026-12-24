import { call, problem } from "./shared.js";
import { pcmPacket, rate } from "./pcm.js";
// Chrome only lets a hidden page record a tab. It passes the sound on to the local service.
class Capture {
    run;
    stream;
    monitor;
    graph;
    node;
    socket;
    timer;
    ready = false;
    offset = 0;
    epoch = 0;
    ended = false;
    // A film that is read ahead sends its sound from the page, with film times.
    port;
    marks = [];
    constructor(run) {
        this.run = run;
    }
    async listen(streamId) {
        const audio = { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } };
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: audio });
        this.stream.getAudioTracks()[0].addEventListener("ended", () => this.fail("The tab's sound ended"));
        // Chrome mutes a tab while it is recorded, so play its sound here.
        this.monitor = new AudioContext();
        this.monitor.createMediaStreamSource(this.stream).connect(this.monitor.destination);
        await this.monitor.resume();
        this.graph = new AudioContext({ sampleRate: rate });
        await this.graph.audioWorklet.addModule("processor.js");
        this.node = new AudioWorkletNode(this.graph, "dialogue-pcm", {
            channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers", outputChannelCount: [1]
        });
        this.graph.createMediaStreamSource(this.stream).connect(this.node);
        this.node.connect(this.graph.destination);
        this.node.onprocessorerror = () => this.fail("Audio processing stopped");
        this.node.port.onmessage = event => this.packet(event.data);
        await this.graph.resume();
    }
    deafen() {
        this.stream?.getTracks().forEach(track => track.stop());
        this.node?.port.close();
        for (const ctx of [this.graph, this.monitor])
            if (ctx && ctx.state !== "closed")
                void ctx.close().catch(() => { });
        this.stream = this.node = this.graph = this.monitor = undefined;
    }
    async start(language, streamId) {
        if (streamId)
            await this.listen(streamId);
        const ws = this.socket = new WebSocket("ws://127.0.0.1:9474/subtitles");
        let opened = false;
        ws.onopen = () => {
            opened = true;
            ws.send(JSON.stringify({ language: language === "auto" ? null : language }));
        };
        ws.onmessage = event => this.event(JSON.parse(event.data));
        ws.onclose = event => this.fail(!opened ? "Start the local service first: run ./scripts/start in the Dialogue folder." :
            event.reason || "The local service stopped. Check its window.");
        this.timer = window.setTimeout(() => this.fail("The models took too long to load"), 90000);
    }
    notify(type, fields = {}) {
        void call("worker", type, { run: this.run, epoch: this.epoch, ...fields }).catch(() => this.fail("Dialogue stopped"));
    }
    event(data) {
        if (this.ended)
            return;
        if (data.type === "loading")
            this.notify("loading");
        else if (data.type === "ready") {
            clearTimeout(this.timer);
            this.ready = true;
            for (let i = 1; i <= this.epoch; i++)
                this.socket.send(JSON.stringify({ reset: i }));
            this.node?.port.postMessage({ epoch: this.epoch });
            this.notify("ready");
        }
        else if (data.epoch !== this.epoch)
            return;
        else if (data.type === "skipped")
            this.notify("skipped");
        else if (data.type === "subtitle") {
            const { id, clock, language, source, translated, start, end } = data;
            this.notify("subtitle", { cue: { id, clock, language, source, translated, from: this.film(start), to: this.film(end) } });
        }
    }
    send(clock, pcm, limit) {
        const ws = this.socket;
        if (ws.bufferedAmount > limit) {
            this.fail("The local service stopped reading");
            return;
        }
        ws.send(pcmPacket(this.epoch, this.offset, clock, pcm));
        this.offset += pcm.length;
    }
    open(epoch) {
        return !this.ended && this.ready && this.socket?.readyState === WebSocket.OPEN && this.epoch === epoch;
    }
    packet(data) {
        if (!this.open(data.epoch))
            return;
        const age = this.graph.currentTime - data.frame / rate;
        this.send(performance.timeOrigin + performance.now() - age * 1000, data.pcm, 32000);
    }
    /** Take the sound from the page's silent copy instead of the tab. */
    read(port) {
        this.deafen();
        this.port?.disconnect();
        this.port = port;
        port.onMessage.addListener((data) => {
            if (this.port !== port || !this.open(data.epoch))
                return;
            const expected = this.film(this.offset);
            if (expected === undefined || Math.abs(expected - data.film) > .05)
                this.marks.push({ offset: this.offset, film: data.film });
            this.send(data.due, new Int16Array(Uint8Array.from(atob(data.pcm), c => c.charCodeAt(0)).buffer), 256000);
        });
        port.onDisconnect.addListener(() => { if (this.port === port)
            this.port = undefined; });
    }
    /** The film time of a sample. The tab's own sound has none. */
    film(offset) {
        const mark = this.marks.findLast(m => m.offset <= offset) ?? this.marks[0];
        return mark && mark.film + (offset - mark.offset) / rate;
    }
    /** Go back to the sound of the tab. */
    async hear(streamId, epoch) {
        this.port?.disconnect();
        this.port = undefined;
        this.deafen();
        this.reset(epoch);
        await this.listen(streamId);
        if (this.ready)
            this.node.port.postMessage({ epoch: this.epoch });
    }
    reset(epoch) {
        if (epoch !== this.epoch + 1)
            throw new Error("Lost track of the sound");
        this.epoch = epoch;
        this.offset = 0;
        this.marks = [];
        if (!this.ready)
            return;
        this.socket.send(JSON.stringify({ reset: epoch }));
        this.node?.port.postMessage({ epoch });
    }
    fail(reason) {
        if (this.ended)
            return;
        this.stop();
        void call("worker", "ended", { run: this.run, note: reason }).catch(() => { });
    }
    stop() {
        this.ended = true;
        clearTimeout(this.timer);
        this.port?.disconnect();
        this.socket?.close();
        this.deafen();
    }
}
let capture;
let run;
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.to !== "audio" || sender.tab || sender.id !== chrome.runtime.id)
        return;
    async function handle() {
        if (msg.type === "begin" && !capture) {
            run = msg.run;
            capture = new Capture(msg.run);
            await capture.start(msg.language, msg.streamId);
        }
        else if (msg.run === run && capture) {
            if (msg.type === "reset")
                capture.reset(msg.epoch);
            if (msg.type === "hear")
                await capture.hear(msg.streamId, msg.epoch);
            if (msg.type === "stop") {
                capture.stop();
                capture = run = undefined;
            }
        }
        else
            throw new Error("The session ended");
    }
    handle().then(() => reply({ ok: true }), error => reply({ ok: false, error: problem(error) }));
    return true;
});
chrome.runtime.onConnect.addListener(port => {
    if (port.name === "ahead" && port.sender?.id === chrome.runtime.id && capture)
        capture.read(port);
    else
        port.disconnect();
});
