export const languages = {
    auto: "Detect", ar: "Arabic", zh: "Chinese", nl: "Dutch", en: "English", fr: "French", de: "German", el: "Greek",
    it: "Italian", ja: "Japanese", ko: "Korean", pl: "Polish", pt: "Portuguese", es: "Spanish", vi: "Vietnamese"
};
export const modes = ["english", "both", "original"];
export const defaults = { language: "auto", mode: "english", size: 26, position: 9, background: 82 };
function bounded(value, min, max, fallback) {
    const number = Math.round(Number(value ?? NaN));
    return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}
export function settings(input = {}) {
    return {
        language: Object.hasOwn(languages, input.language ?? "") ? input.language : defaults.language,
        mode: modes.includes(input.mode) ? input.mode : defaults.mode,
        size: bounded(input.size, 14, 52, defaults.size),
        position: bounded(input.position, 2, 45, defaults.position),
        background: bounded(input.background, 0, 100, defaults.background)
    };
}
export function problem(error) {
    return error instanceof Error ? error.message : String(error);
}
export async function call(to, type, fields = {}) {
    const reply = await chrome.runtime.sendMessage({ to, type, ...fields });
    if (!reply?.ok)
        throw new Error(reply?.error || "Dialogue is unavailable");
    return reply.value;
}
