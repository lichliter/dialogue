import { call, problem, settings } from "./shared.js";
// Handle one message at a time. Chrome may suspend this worker, so the session lives in its
// session storage, which holds identifiers and status but never any words.
let queue = Promise.resolve();
function ordered(work) {
    const result = queue.then(work);
    queue = result.then(() => { }, () => { });
    return result;
}
const trusted = chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
const audioURL = chrome.runtime.getURL("offscreen.html");
const popupURL = chrome.runtime.getURL("popup.html");
async function active() { return (await chrome.storage.session.get("active")).active; }
async function save(a) { await chrome.storage.session.set({ active: a }); }
async function config() {
    return settings((await chrome.storage.local.get("settings")).settings);
}
async function hasAudio() {
    return (await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [audioURL]
    })).length > 0;
}
function overlay(a, type, fields = {}) {
    if (!a.documentId)
        throw new Error("The page is loading");
    return chrome.tabs.sendMessage(a.tabId, { to: "overlay", type, run: a.run, epoch: a.epoch, ...fields }, { documentId: a.documentId });
}
/** Put the subtitles on the page. Says whether its film can be read ahead. */
async function attach(a) {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: a.tabId }, files: ["ahead.js", "overlay.js"] });
    if (!result?.documentId)
        throw new Error("Subtitles can't be shown on this page");
    a.documentId = result.documentId;
    await save(a);
    return (await overlay(a, "activate", { look: await config() }))?.film === true;
}
async function stop(a, notice = "") {
    await chrome.storage.session.remove("active");
    await chrome.storage.session.set({ notice });
    if (a.documentId)
        await overlay(a, "stop").catch(() => { });
    if (await hasAudio()) {
        await call("audio", "stop", { run: a.run }).catch(() => { });
        await chrome.offscreen.closeDocument();
    }
    await chrome.action.setBadgeText({ text: "" });
}
/** Nothing from before this moment belongs to what the viewer hears next. */
function restart(a, ahead) {
    a.ahead = ahead;
    a.epoch++;
    delete a.delay;
}
async function reset(a) {
    restart(a, a.ahead);
    await save(a);
    await call("audio", "reset", { run: a.run, epoch: a.epoch });
    if (a.documentId)
        await overlay(a, "clear").catch(() => { });
}
/** Listen to the tab. */
async function hear(a) {
    restart(a, false);
    await save(a);
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: a.tabId });
    await call("audio", "hear", { run: a.run, epoch: a.epoch, streamId });
    if (a.documentId)
        await overlay(a, "live").catch(() => { });
}
/** Read the film ahead of the viewer. If that doesn't work, listen to the tab. */
async function read(a) {
    const reply = await overlay(a, "read").catch(() => undefined);
    if (!reply?.reading)
        await hear(a);
}
/** A film turned up while listening to the tab. */
async function follow(a) {
    restart(a, true);
    await save(a);
    await call("audio", "reset", { run: a.run, epoch: a.epoch });
    await overlay(a, "clear").catch(() => { });
    await read(a);
}
async function start() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id === undefined || !tab.url)
        throw new Error("Open the tab with the video first");
    if (tab.url.startsWith("file:") && !await chrome.extension.isAllowedFileSchemeAccess()) {
        throw new Error("Turn on Allow access to file URLs in Dialogue’s extension details.");
    }
    const a = { run: crypto.randomUUID(), tabId: tab.id, origin: new URL(tab.url).origin,
        epoch: 0, phase: "Connecting", ahead: false, skipped: 0 };
    try {
        if (await hasAudio())
            await chrome.offscreen.closeDocument();
        a.ahead = await attach(a);
        await save(a);
        await chrome.offscreen.createDocument({
            url: "offscreen.html", reasons: [chrome.offscreen.Reason.USER_MEDIA],
            justification: "Record the tab and send its sound to the subtitle service on this computer."
        });
        const streamId = a.ahead ? undefined : await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
        await call("audio", "begin", { run: a.run, streamId, language: (await config()).language });
        await chrome.action.setBadgeBackgroundColor({ color: "#13695e" });
        await chrome.action.setBadgeText({ text: "…" });
    }
    catch (error) {
        await stop(a, problem(error));
        throw error;
    }
}
async function fromPopup(type, input, a) {
    if (type === "state") {
        if (a && !await hasAudio())
            await stop(a, "The recording ended");
        return { ...await chrome.storage.session.get(["active", "notice"]), config: await config() };
    }
    if (type === "settings") {
        const chosen = settings(input);
        await chrome.storage.local.set({ settings: chosen });
        if (a?.documentId)
            await overlay(a, "look", { look: chosen }).catch(() => { });
    }
    if (type === "start" && !a)
        await start();
    if (type === "stop" && a)
        await stop(a);
}
async function fromAudio(msg, a) {
    if (msg.type === "ended")
        return stop(a, msg.note);
    if (msg.type === "loading")
        a.phase = "Loading models";
    if (msg.type === "ready") {
        a.phase = "Listening";
        await chrome.action.setBadgeText({ text: "ON" });
        await save(a);
        if (a.ahead)
            await read(a);
        return;
    }
    if (msg.epoch !== a.epoch)
        return;
    if (msg.type === "skipped")
        a.skipped++;
    if (msg.type === "subtitle" && a.documentId) {
        const shown = await overlay(a, "subtitle", { cue: msg.cue }).catch(() => undefined);
        a.language = msg.cue.language;
        if (Number.isFinite(shown?.delay))
            a.delay = shown.delay;
    }
    await save(a);
}
async function fromPage(type, a) {
    if (type === "reset")
        await reset(a);
    if (type === "lost" && a.ahead)
        await hear(a);
    if (type === "film" && !a.ahead && a.phase === "Listening")
        await follow(a);
}
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.to !== "worker" || sender.id !== chrome.runtime.id)
        return;
    ordered(async () => {
        await trusted;
        const a = await active();
        if (sender.url === popupURL)
            return fromPopup(msg.type, msg.config, a);
        if (!a)
            return;
        try {
            if (sender.url === audioURL && msg.run === a.run)
                await fromAudio(msg, a);
            else if (sender.tab?.id === a.tabId && sender.documentId === a.documentId)
                await fromPage(msg.type, a);
        }
        catch (error) {
            await stop(a, problem(error));
        }
    }).then(value => reply({ ok: true, value }), error => reply({ ok: false, error: problem(error) }));
    return true;
});
chrome.tabs.onRemoved.addListener(tabId => void ordered(async () => {
    const a = await active();
    if (a?.tabId === tabId)
        await stop(a, "The tab was closed");
}));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (!change.status && !change.url)
        return;
    void ordered(async () => {
        const a = await active();
        if (a?.tabId !== tabId)
            return;
        const url = change.url || tab.url;
        if (!url || new URL(url).origin !== a.origin)
            return stop(a, "You left the site. Start again on this page.");
        try {
            if (change.status === "loading") {
                // The page is being replaced, and the overlay goes with it.
                a.documentId = undefined;
                await (a.ahead ? hear(a) : reset(a));
            }
            else if (change.url && !a.ahead)
                await reset(a);
            if (change.status === "complete" && !a.documentId && await attach(a) && a.phase === "Listening")
                await follow(a);
        }
        catch {
            await stop(a, "Open Dialogue on this page to start again.");
        }
    });
});
