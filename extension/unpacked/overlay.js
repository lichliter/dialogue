"use strict";
(() => {
    const page = globalThis;
    if (page.dialogueOverlay)
        return;
    page.dialogueOverlay = true;
    // A popover sits above everything, full screen included. The shadow root keeps the page's styles out.
    const host = document.createElement("div");
    host.setAttribute("popover", "manual");
    const set = (key, value) => host.style.setProperty(key, value, "important");
    for (const [key, value] of Object.entries({
        all: "initial", position: "fixed", inset: "auto", margin: "0", padding: "0", border: "0",
        "z-index": "2147483647", "pointer-events": "none", overflow: "visible", background: "transparent",
        transform: "translate(-50%, -100%)", "text-align": "center", "color-scheme": "dark"
    }))
        set(key, value);
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
    .box { display: inline-block; box-sizing: border-box; max-width: 100%; text-wrap: balance;
      border-radius: 6px; padding: .22em .55em; background: var(--back); color: white; text-align: center;
      font: 600 min(var(--size), 7.2vh, 6.8vw)/1.25 system-ui, sans-serif; text-shadow: 0 1px 3px #111;
      overflow-wrap: anywhere; }
    .line + .line { margin-top: .2em; }
    .original { margin-top: .14em; font-size: .78em; font-weight: 450; color: #eee; }
    .prior { font-size: .9em; color: #eee; }
  `;
    const box = document.createElement("div");
    box.className = "box";
    root.append(style, box);
    let run = "", epoch = 0, pending = 0;
    let look;
    let player;
    let cue;
    let prior;
    let shownAt = 0;
    let priorTimer;
    let hideTimer;
    // Subtitles read ahead of the viewer wait here for their moment in the film.
    let ahead;
    let ready = [];
    const listeners = new AbortController();
    function choosePlayer() {
        const fullscreen = document.fullscreenElement;
        if (fullscreen instanceof HTMLMediaElement)
            return fullscreen;
        let best;
        let score = 0;
        for (const video of (fullscreen || document).querySelectorAll("video")) {
            const rect = video.getBoundingClientRect();
            const area = Math.max(0, Math.min(innerWidth, rect.right) - Math.max(0, rect.left)) *
                Math.max(0, Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top));
            const rank = area > 0 && !video.paused ? innerWidth * innerHeight + area : area;
            if (rank > score) {
                score = rank;
                best = video;
            }
        }
        return best || document.querySelector("audio") || undefined;
    }
    function place() {
        player = choosePlayer();
        if (!cue)
            return;
        const rect = player instanceof HTMLVideoElement ? player.getBoundingClientRect() : null;
        const x = Math.max(0, rect?.left ?? 0), y = Math.max(0, rect?.top ?? 0);
        const w = Math.max(1, Math.min(innerWidth, rect?.right ?? innerWidth) - x);
        const h = Math.max(1, Math.min(innerHeight, rect?.bottom ?? innerHeight) - y);
        set("left", (x + w / 2) + "px");
        set("top", (y + h * (1 - look.position / 100)) + "px");
        set("width", Math.min(w * .94, 1200) + "px");
    }
    function row(line, name) {
        const element = document.createElement("div");
        element.className = name;
        const text = (content, lang, kind) => {
            const part = document.createElement("div");
            if (kind)
                part.className = kind;
            part.lang = lang;
            part.dir = "auto";
            part.textContent = content;
            element.append(part);
        };
        if (look.mode === "original")
            text(line.source, line.language);
        else
            text(line.translated, "en");
        if (look.mode === "both" && line.source !== line.translated)
            text(line.source, line.language, "original");
        return element;
    }
    function render() {
        if (!cue)
            return;
        box.replaceChildren(...(prior ? [row(prior, "line prior")] : []), row(cue, "line"));
        set("--size", look.size + "px");
        set("--back", `rgb(12 16 20 / ${look.background}%)`);
        place();
        if (!host.isConnected)
            document.documentElement.append(host);
        if (!host.matches(":popover-open"))
            host.showPopover();
    }
    function hide() {
        clearTimeout(hideTimer);
        clearTimeout(priorTimer);
        cue = prior = undefined;
        if (host.matches(":popover-open"))
            host.hidePopover();
        host.remove();
    }
    function clear() {
        ready = [];
        hide();
    }
    /** Listening to the tab, a subtitle shows as soon as it arrives. */
    function show(next) {
        const now = performance.now();
        const left = shownAt + 2200 - now;
        clearTimeout(priorTimer);
        // A quick reply can come while the last line is still being read. Keep that one above it.
        prior = cue && left > 0 ? cue : undefined;
        if (prior)
            priorTimer = window.setTimeout(() => { prior = undefined; render(); }, left);
        shownAt = now;
        cue = next;
        render();
        expire();
    }
    function expire() {
        clearTimeout(hideTimer);
        if (cue && !ahead && !player?.paused)
            hideTimer = window.setTimeout(clear, 5500);
    }
    /** Reading ahead, the film's own clock decides. */
    function follow() {
        if (!ahead)
            return;
        requestAnimationFrame(follow);
        if (!player || pending)
            return;
        const now = ahead.visible(ready, player.currentTime);
        if (now.current === cue && now.prior === prior)
            return;
        if (!now.current) {
            hide();
            return;
        }
        cue = now.current;
        prior = now.prior;
        render();
    }
    function live() {
        ahead?.close();
        ahead = undefined;
    }
    function tell(type) {
        clear();
        const asked = run;
        pending++;
        chrome.runtime.sendMessage({ to: "worker", type }).catch(() => { }).finally(() => { if (run === asked)
            pending--; });
    }
    function onMediaChange(event) {
        const selected = choosePlayer();
        const mine = event.target === player || event.target === selected;
        // Reading ahead, only a jump outside the part already read breaks the thread.
        const kept = ahead && event.target === player && (event.type === "ratechange" ||
            event.type === "seeking" && ahead.covers(player.currentTime));
        if (mine && !kept)
            tell(ahead && event.type === "emptied" ? "lost" : "reset");
        player = selected;
    }
    for (const kind of ["pause", "play"])
        document.addEventListener(kind, event => {
            if (event.target === player)
                expire();
        }, { capture: true, signal: listeners.signal });
    for (const kind of ["seeking", "ratechange", "emptied"]) {
        document.addEventListener(kind, onMediaChange, { capture: true, signal: listeners.signal });
    }
    document.addEventListener("fullscreenchange", () => {
        if (host.matches(":popover-open"))
            host.hidePopover();
        render();
    }, { signal: listeners.signal });
    const poll = window.setInterval(() => { if (cue)
        place(); }, 250);
    function receive(msg, sender, reply) {
        if (msg?.to !== "overlay" || sender.id !== chrome.runtime.id)
            return;
        if (msg.type === "activate") {
            live();
            clear();
            if (run !== msg.run)
                pending = 0;
            ({ run, epoch, look } = msg);
            player = choosePlayer();
            reply({ film: Boolean(page.dialogueAhead?.film()) });
            return;
        }
        if (msg.run !== run)
            return;
        if (msg.type === "read") {
            const reader = page.dialogueAhead;
            void reader.open(epoch, () => tell("lost"), () => tell("reset")).catch(() => false).then(reading => {
                const idle = !ahead;
                ahead = reading ? reader : undefined;
                if (reading && idle)
                    follow();
                reply({ reading });
            });
            return true;
        }
        if (msg.type === "clear" || msg.type === "live") {
            if (msg.type === "live")
                live();
            clear();
            epoch = msg.epoch;
            ahead?.begin(epoch);
        }
        else if (msg.type === "look") {
            look = msg.look;
            render();
        }
        else if (msg.type === "stop") {
            live();
            clear();
            listeners.abort();
            clearInterval(poll);
            chrome.runtime.onMessage.removeListener(receive);
            delete page.dialogueOverlay;
        }
        else if (msg.type === "subtitle" && !pending && msg.epoch === epoch) {
            if (ahead && player && msg.cue.from !== undefined) {
                ready = ahead.arrange(ready, msg.cue, player.currentTime);
                reply({ delay: player.currentTime - msg.cue.from });
            }
            else {
                show(msg.cue);
                reply({ delay: Math.max(0, performance.timeOrigin + performance.now() - msg.cue.clock) / 1000 });
            }
            return;
        }
        reply();
    }
    chrome.runtime.onMessage.addListener(receive);
})();
