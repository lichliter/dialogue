import {call, languages, problem, settings, type Active, type Settings} from "./shared.js";
const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const fields = ["language", "mode", "size", "position", "background"] as const;
const sliders = ["size", "position", "background"];
const toggle = get<HTMLButtonElement>("toggle");
let active = false;
let busy = false;
let error = "";
const chosen = () => settings(Object.fromEntries(fields.map(id => [id, get<HTMLInputElement>(id).value])));
function amounts() {
  for (const id of sliders) get(id + "Value").textContent = get<HTMLInputElement>(id).value + (id === "size" ? " px" : "%");
}
function status(a?: Active) {
  if (a?.phase !== "Listening") return "";
  const time = a.delay === undefined ? "" : a.delay > 0 ? `${a.delay.toFixed(1)} s behind` :
    `ready ${(-a.delay).toFixed(0)} s early`;
  return [a.language && languages[a.language], time].filter(Boolean).join(" · ");
}
async function refresh(first = false) {
  const state = await call<{config: Settings; active?: Active; notice?: string}>("worker", "state");
  if (first) {
    for (const id of fields) get<HTMLInputElement>(id).value = String(state.config[id]);
    amounts();
  }
  const a = state.active;
  active = Boolean(a);
  get("phase").textContent = !a ? "Off" : a.phase === "Listening" && a.ahead ? "Reading ahead" : a.phase;
  get("status").textContent = status(a);
  get("note").textContent = [error || (a ? "" : state.notice),
    a?.skipped ? `Skipped ${a.skipped} line${a.skipped === 1 ? "" : "s"} to keep up.` : ""].filter(Boolean).join(" ");
  toggle.textContent = active ? "Stop subtitles" : "Start subtitles";
  toggle.disabled = busy;
  get<HTMLSelectElement>("language").disabled = active;
}
const fail = (e: unknown) => { error = problem(e); get("note").textContent = error; };
get("language").append(...Object.entries(languages).map(([code, name]) => new Option(name, code)));
for (const id of fields) {
  get(id).addEventListener("input", amounts);
  get(id).addEventListener("change", () => void call("worker", "settings", {config: chosen()}).catch(fail));
}
toggle.addEventListener("click", async () => {
  busy = toggle.disabled = true;
  error = "";
  try { await call("worker", active ? "stop" : "start"); }
  catch (e) { fail(e); }
  busy = false;
  await refresh().catch(fail);
});
refresh(true).then(() => setInterval(() => { if (!busy) void refresh().catch(fail); }, 700)).catch(fail);
