"use strict";
// Subtitles on time. When a page's player streams a plain HLS playlist, a second, silent copy of the
// film plays some seconds ahead of the visible one, so each subtitle is ready when its line starts.
(() => {
    const isolated = globalThis;
    if (isolated.dialogueAhead)
        return;
    const processor = globalThis.MediaStreamTrackProcessor;
    const rate = 16000;
    // At double speed, 32 kHz holds exactly 16 kHz of film.
    const graphRate = 2 * rate;
    const target = 25;
    /** The speed of the copy for its lead in seconds: catch up at double speed, then keep pace. 0 waits. */
    function pace(lead, speed) {
        if (lead > target + 5)
            return 0;
        if (lead < target - 7)
            return 2;
        if (speed === 0)
            return lead < target + 3 ? 1 : 0;
        return lead >= target ? 1 : speed;
    }
    /** Turn sound at any whole number of samples per step into 16 kHz, without folding high tones down. */
    class Resampler {
        step;
        held = new Float32Array(0);
        kernel;
        constructor(step) {
            this.step = step;
            const half = 16 * step;
            this.kernel = Float32Array.from({ length: 2 * half + 1 }, (_, i) => {
                const x = (i - half) / step;
                return (x ? Math.sin(Math.PI * x) / (Math.PI * x) : 1) * Math.cos(Math.PI * x / 34) ** 2 / step;
            });
        }
        push(input) {
            if (this.step === 1)
                return input;
            const all = new Float32Array(this.held.length + input.length);
            all.set(this.held);
            all.set(input, this.held.length);
            const count = Math.max(0, Math.floor((all.length - this.kernel.length) / this.step) + 1);
            const output = new Float32Array(count);
            for (let i = 0, start = 0; i < count; i++, start += this.step) {
                let sum = 0;
                for (let k = 0; k < this.kernel.length; k++)
                    sum += all[start + k] * this.kernel[k];
                output[i] = sum;
            }
            this.held = all.slice(count * this.step);
            return output;
        }
    }
    /** How long a caption takes to read, in seconds. */
    function reading(cue) {
        return Math.max(1.3, Math.min(6, .5 + cue.translated.length / 16));
    }
    /** Put a finished subtitle on the film's clock. One that comes too late to help is left out. */
    function arrange(cues, cue, now) {
        if (cue.from === undefined || cue.to === undefined || now > cue.to + 4)
            return cues;
        const from = Math.max(cue.from, now);
        return [...cues, { cue, from, until: Math.max(cue.to + .5, from + reading(cue)) }].sort((a, b) => a.from - b.from);
    }
    /** The subtitle for this moment, and the one before it if there was no time to read that yet. */
    function visible(cues, now) {
        let at = cues.length - 1;
        while (at >= 0 && cues[at].from > now)
            at--;
        const current = cues[at];
        if (!current)
            return {};
        // Bridge a gap that is too short to notice.
        const next = cues[at + 1];
        const until = next && next.from - current.until < .4 ? Math.max(current.until, next.from) : current.until;
        if (now >= until)
            return {};
        const before = cues[at - 1];
        const kept = before && now < Math.min(before.until, before.from + 2.2);
        return { current: current.cue, prior: kept ? before.cue : undefined };
    }
    const playlist = /\.m3u8(?:$|[?#])/;
    function film() {
        if (!processor || !document.createElement("video").canPlayType("application/vnd.apple.mpegurl"))
            return;
        const size = (v) => v.clientWidth * v.clientHeight;
        // Advertisements are shorter, and a live stream has no end.
        const player = [...document.querySelectorAll("video")]
            .filter(v => Number.isFinite(v.duration) && v.duration > 90).sort((a, b) => size(b) - size(a))[0];
        if (!player)
            return;
        const loaded = performance.getEntriesByType("resource").map(entry => entry.name);
        const addresses = [...new Set([player.currentSrc, ...loaded])].filter(address => playlist.test(address));
        return addresses.length ? { player, addresses } : undefined;
    }
    function until(element, ready, ms) {
        return new Promise(resolve => {
            const end = performance.now() + ms;
            (function check() {
                if (ready())
                    resolve(true);
                else if (element.error || performance.now() > end)
                    resolve(false);
                else
                    setTimeout(check, 40);
            })();
        });
    }
    class Reader {
        player;
        epoch;
        lost;
        jump;
        copy = document.createElement("video");
        graph = new AudioContext({ sampleRate: graphRate });
        port = chrome.runtime.connect({ name: "ahead" });
        sound;
        timer;
        delay;
        resampler = new Resampler(1);
        packet = new Int16Array(4096);
        used = 0;
        start = 0; // Where in the film this reading began.
        clock = 0; // The film time of the next sample.
        opened = false;
        active = false; // Samples now belong to this reading.
        behind = 0;
        skips = 0;
        closed = false;
        constructor(player, epoch, lost, jump) {
            this.player = player;
            this.epoch = epoch;
            this.lost = lost;
            this.jump = jump;
            this.port.onDisconnect.addListener(() => this.close());
        }
        /** Load the copy. Only a film of the same length is the same film. */
        async open(addresses) {
            const { copy, graph } = this;
            copy.crossOrigin = "anonymous";
            copy.preload = "auto";
            copy.preservesPitch = false;
            for (const address of addresses) {
                copy.src = address;
                await until(copy, () => copy.readyState >= 1, 10000);
                if (this.closed)
                    return false;
                if (Math.abs(copy.duration - this.player.duration) < 3)
                    break;
            }
            if (!(Math.abs(copy.duration - this.player.duration) < 3))
                return false;
            const output = graph.createMediaStreamDestination();
            output.channelCount = 1;
            output.channelCountMode = "explicit";
            graph.createMediaElementSource(copy).connect(output);
            const track = output.stream.getAudioTracks()[0];
            this.sound = new processor({ track, maxBufferSize: 500 }).readable.getReader();
            void this.pump(this.sound);
            // Chrome only lets a page make sound after a click in it.
            await Promise.race([graph.resume(), new Promise(resolve => setTimeout(resolve, 3000))]);
            if (this.closed || graph.state !== "running")
                return false;
            this.opened = true;
            this.begin(this.epoch);
            return true;
        }
        async pump(sound) {
            for (;;) {
                const { value, done } = await sound.read().catch(() => ({ value: undefined, done: true }));
                if (done || !value)
                    return;
                const samples = new Float32Array(value.numberOfFrames);
                value.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
                value.close();
                this.hear(samples);
            }
        }
        hear(samples) {
            const { copy } = this;
            // The graph keeps running, in silence, while the copy waits.
            if (!this.active || copy.paused || copy.seeking || copy.readyState < 3)
                return;
            if (Math.abs(this.clock - copy.currentTime) > .15)
                this.clock = copy.currentTime;
            const step = graphRate / rate / copy.playbackRate;
            if (step !== this.resampler.step)
                this.resampler = new Resampler(step);
            this.clock += samples.length / graphRate * copy.playbackRate;
            const film = this.resampler.push(samples);
            for (const sample of film) {
                const level = Math.max(-1, Math.min(1, sample));
                this.packet[this.used++] = Math.round(level * (level < 0 ? 32768 : 32767));
                if (this.used === this.packet.length)
                    this.send();
            }
        }
        send() {
            const first = this.clock - this.used / rate;
            this.used = 0;
            // The moment the viewer will hear this, so the service knows how much time it has.
            const due = Date.now() + (first - this.player.currentTime) / Math.max(.25, this.player.playbackRate) * 1000;
            let bytes = "";
            const raw = new Uint8Array(this.packet.buffer);
            for (let i = 0; i < raw.length; i += 4096)
                bytes += String.fromCharCode(...raw.subarray(i, i + 4096));
            try {
                this.port.postMessage({ epoch: this.epoch, film: first, due, pcm: btoa(bytes) });
            }
            catch {
                this.close();
            }
        }
        /** Read on from where the viewer is. Dragging the time bar asks for this many times in a row. */
        begin(epoch) {
            this.epoch = epoch;
            if (!this.opened)
                return;
            this.active = false;
            this.copy.pause();
            clearTimeout(this.delay);
            this.delay = window.setTimeout(() => void this.seek(epoch), 150);
        }
        async seek(epoch) {
            const { copy, player } = this;
            copy.currentTime = Math.max(0, player.currentTime - .5);
            const ready = await until(copy, () => epoch !== this.epoch || !copy.seeking && copy.readyState >= 3, 15000);
            if (epoch !== this.epoch || this.closed)
                return;
            if (!ready)
                return this.fail();
            this.start = this.clock = copy.currentTime;
            this.used = this.behind = 0;
            this.resampler = new Resampler(1);
            this.active = true;
            clearInterval(this.timer);
            this.timer = window.setInterval(() => this.follow(), 200);
            this.follow();
        }
        follow() {
            const { copy, player } = this;
            if (!this.active)
                return;
            if (copy.error)
                return this.fail();
            if (copy.ended) {
                // Silence lets the service finish the last line.
                this.active = false;
                this.clock = copy.duration;
                this.packet.fill(0);
                for (let i = 0; i < 4; i++) {
                    this.used = this.packet.length;
                    this.clock += this.used / rate;
                    this.send();
                }
                return;
            }
            const lead = copy.currentTime - player.currentTime;
            const speed = pace(lead, copy.paused ? 0 : copy.playbackRate);
            if (!speed)
                copy.pause();
            else {
                copy.playbackRate = speed;
                if (copy.paused)
                    void copy.play().catch(() => { });
            }
            // A copy that can't keep up is no use. Skip to the viewer once or twice, then give up.
            this.behind = lead < -1 && !player.paused ? this.behind + 1 : 0;
            if (this.behind > 25) {
                this.behind = 0;
                if (++this.skips > 2)
                    this.fail();
                else
                    this.jump();
            }
        }
        covers(time) {
            return this.active && time >= this.start && time <= this.copy.currentTime + .5;
        }
        fail() {
            if (this.closed)
                return;
            this.close();
            this.lost();
        }
        close() {
            if (this.closed)
                return;
            this.closed = true;
            this.active = false;
            clearInterval(this.timer);
            clearTimeout(this.delay);
            void this.sound?.cancel().catch(() => { });
            this.copy.pause();
            this.copy.removeAttribute("src");
            this.copy.load();
            void this.graph.close().catch(() => { });
            this.port.disconnect();
        }
    }
    let reader;
    isolated.dialogueAhead = {
        pace, arrange, visible, Resampler, film,
        async open(epoch, lost, jump) {
            reader?.close();
            const found = film();
            if (!found)
                return false;
            const mine = reader = new Reader(found.player, epoch, lost, jump);
            const reading = await mine.open(found.addresses);
            if (!reading)
                mine.close();
            return reading;
        },
        begin(epoch) { reader?.begin(epoch); },
        covers: time => reader?.covers(time) ?? false,
        close() { reader?.close(); reader = undefined; }
    };
    // Tell the extension about each film once it plays. By then the viewer has clicked on the page,
    // and Chrome allows the copy to run. The extension only acts while subtitles are on.
    let announced;
    const watch = setInterval(() => {
        const found = film();
        if (!found || found.player.paused || found.player === announced)
            return;
        announced = found.player;
        found.player.addEventListener("emptied", () => { announced = undefined; }, { once: true });
        try {
            chrome.runtime.sendMessage({ to: "worker", type: "film" }).catch(() => { });
        }
        catch {
            clearInterval(watch);
        } // The extension was reloaded. The page needs a refresh too.
    }, 700);
})();
