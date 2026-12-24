export const languages: Record<string, string> = {
  auto: "Detect", ar: "Arabic", zh: "Chinese", nl: "Dutch", en: "English", fr: "French", de: "German", el: "Greek",
  it: "Italian", ja: "Japanese", ko: "Korean", pl: "Polish", pt: "Portuguese", es: "Spanish", vi: "Vietnamese"
};
export const modes = ["english", "both", "original"] as const;

export interface Look {
  mode: typeof modes[number];
  size: number;
  position: number;
  background: number;
}
export interface Settings extends Look { language: string; }
export const defaults: Settings = {language: "auto", mode: "english", size: 26, position: 9, background: 82};

function bounded(value: unknown, min: number, max: number, fallback: number) {
  const number = Math.round(Number(value ?? NaN));
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}
export function settings(input: Partial<Settings> = {}): Settings {
  return {
    language: Object.hasOwn(languages, input.language ?? "") ? input.language! : defaults.language,
    mode: modes.includes(input.mode!) ? input.mode! : defaults.mode,
    size: bounded(input.size, 14, 52, defaults.size),
    position: bounded(input.position, 2, 45, defaults.position),
    background: bounded(input.background, 0, 100, defaults.background)
  };
}
/** One session: subtitles on one tab, from Start to Stop. */
export interface Active {
  run: string;
  tabId: number;
  origin: string;
  documentId?: string;
  epoch: number;          // Goes up at every jump, so nothing from before it is shown.
  phase: "Connecting" | "Loading models" | "Listening";
  ahead: boolean;         // A silent copy of the film is read ahead of the viewer.
  language?: string;      // What the last line was spoken in.
  delay?: number;         // Seconds from the end of the last line to its subtitle. Negative is early.
  skipped: number;
}
export interface Subtitle {
  id: number;
  clock: number;          // When the viewer hears the last word, in milliseconds.
  language: string;
  source: string;
  translated: string;
  from?: number;          // Film time of the first and last words, when read ahead.
  to?: number;
}
export interface Timed { cue: Subtitle; from: number; until: number; }
// Set by ahead.js and used by overlay.js in the same page.
export interface Ahead {
  pace(lead: number, speed: number): number;
  arrange(cues: Timed[], cue: Subtitle, now: number): Timed[];
  visible(cues: Timed[], now: number): {current?: Subtitle; prior?: Subtitle};
  Resampler: new (step: number) => {push(input: Float32Array): Float32Array};
  film(): {player: HTMLVideoElement; addresses: string[]} | undefined;
  open(epoch: number, lost: () => void, jump: () => void): Promise<boolean>;
  begin(epoch: number): void;
  covers(time: number): boolean;
  close(): void;
}
export function problem(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export async function call<T>(to: "worker" | "audio", type: string, fields: object = {}): Promise<T> {
  const reply = await chrome.runtime.sendMessage({to, type, ...fields});
  if (!reply?.ok) throw new Error(reply?.error || "Dialogue is unavailable");
  return reply.value as T;
}
