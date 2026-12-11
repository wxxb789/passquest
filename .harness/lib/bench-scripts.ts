import { pageScript, SKILL, STUB_PROVIDER } from "./desktop-page.ts";
import { TITLEBAR_LIBRARY } from "./ux-page.ts";

/** The first audited layout (Q-0012-05); the desktop-ux gate audits this width too. */
export const CONTENT_SIZE = "1280x800";
const [contentWidth, contentHeight] = CONTENT_SIZE.split("x");
export const CONTENT_WIDTH = Number(contentWidth);
export const CONTENT_HEIGHT = Number(contentHeight);
export const RAF_TICKS = 30;
/** 30 ticks is a real cadence even on a loaded runner; a throttled window cannot reach them inside this budget. */
export const RAF_BUDGET_MS = 4000;
export const SHOT_STATES = ["today", "today-dark", "sheet-open", "practice-independent", "feedback-coach", "settings-row", "report"] as const;
export type ShotState = (typeof SHOT_STATES)[number];

const HELPERS = `
const benchNow = () => performance.now();
const benchLoading = () => q('#stage [aria-busy="true"]');
// Mutation-driven waiter: avoids the 50 ms poll grid of desktop-page.ts until() so same-build pairs do not bucket-flip.
const benchWaitAt = (what, probe, ms = 15000) => {
  const deadline = benchNow() + ms;
  const first = probe() ? benchNow() : null;
  if (first !== null) return Promise.resolve(first);
  const { promise, resolve, reject } = Promise.withResolvers();
  const timeout = new Error("timed out waiting for " + what + situation());
  const observer = new MutationObserver(() => {
    const at = probe() ? benchNow() : null;
    if (at !== null) resolve(at);
    else if (benchNow() > deadline) reject(timeout);
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
  const timer = setTimeout(() => reject(timeout), ms);
  return promise.finally(() => {
    observer.disconnect();
    clearTimeout(timer);
  });
};
const benchViewport = () => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio });
const benchFrames = (frames) => {
  const durations = [];
  for (let i = 1; i < frames.length; i++) durations.push(frames[i] - frames[i - 1]);
  return durations;
};
// Pin live clocks and per-launch measurements so identical builds render identical PNGs.
const benchPinClocks = () => {
  for (const el of document.querySelectorAll("[data-clock]")) {
    if (el.dataset.clock === "since" || el.dataset.clock === "until") el.textContent = "0:00";
    el.removeAttribute("data-clock");
  }
};
const benchPinMeasurements = () => {
  for (const [selector, text] of [['[data-testid="elapsed"] .num', "0:00"], ['[data-testid="coach-reply"] .rmeta .num', "0.0 s"], ['[data-testid="update-row"] .model .num', "0.0.0"]]) {
    const el = q(selector);
    if (el) el.textContent = text;
  }
};
// Disable hit-testing so the runner's cursor cannot trigger hover states during synthetic-driven captures.
const benchInertPointer = () => {
  const style = document.createElement("style");
  style.textContent = "*,*::before,*::after{pointer-events:none!important}";
  document.head.append(style);
};
const benchSettle = () => {
  const style = document.createElement("style");
  style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
  document.head.append(style);
};
const benchCapture = async (state) => {
  benchSettle();
  benchPinClocks();
  benchPinMeasurements();
  await sleep(400);
  benchPinClocks();
  benchPinMeasurements();
  return await window.mygo.call("SmokeShot.Capture", state);
};
let benchLoaf = { supported: false, entries: 0, totalMs: 0, maxMs: 0 };
if (typeof PerformanceObserver === "function" && (PerformanceObserver.supportedEntryTypes || []).includes("long-animation-frame")) {
  benchLoaf = { supported: true, entries: 0, totalMs: 0, maxMs: 0 };
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      benchLoaf.entries++;
      benchLoaf.totalMs += entry.duration;
      if (entry.duration > benchLoaf.maxMs) benchLoaf.maxMs = entry.duration;
    }
  });
  observer.observe({ type: "long-animation-frame", buffered: true });
}
`;

/** Frame-cadence guard used by measured/shot shown windows (never by the hidden prepare launch). */
const GUARD_HELPERS = `
const benchRafGuard = async () => {
  let ticks = 0;
  const from = benchNow();
  const { promise, resolve } = Promise.withResolvers();
  const step = () => {
    ticks++;
    if (ticks >= ${RAF_TICKS} || benchNow() - from >= ${RAF_BUDGET_MS}) resolve();
    else requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  await promise;
  return { visibility: document.visibilityState, ticks, elapsedMs: benchNow() - from };
};
`;

const DRIVERS: Record<ShotState, string> = {
  today: `await today();`,
  "today-dark": `await today();
const benchTheme = () => document.documentElement.dataset.theme;
if (benchTheme() !== "dark") {
  q('[data-act="theme"]').click();
  await until("the dark theme", () => benchTheme() === "dark");
}
document.activeElement?.blur();
await sleep(250);`,
  "sheet-open": `await today();
await click('[data-act="sheet"][data-v="pick"]');
await until("the practice sheet", () => q('#layer [aria-modal="true"]'));`,
  "practice-independent": `await startFromSheet("start-skill", "${SKILL}");
await sleep(250);`,
  "feedback-coach": `await startFromSheet("start-skill", "${SKILL}");
await answer("2");
await until("the coach call strip", () => q('[data-act="coach-send"]') && !q('[data-act="coach-send"]').disabled, 30000);
const budget = q('[data-testid="call-strip"] b.num')?.textContent ?? "";
q('[data-act="coach-send"]').click();
const reply = await until("the coach reply", () => q('[data-testid="coach-reply"]') || q('[data-testid="coach-failure"]'), 30000);
if (reply.matches('[data-testid="coach-reply"]')) await until("the spent budget slot", () => (q('[data-testid="call-strip"] b.num')?.textContent ?? "") !== budget, 30000);
await sleep(200);`,
  "settings-row": `await today();
location.hash = "#/settings";
const row = await until("the ${STUB_PROVIDER} provider row", () => q('[data-act="row"][data-v="${STUB_PROVIDER}"]'), 15000);
row.focus();
row.click();
await until("the expanded row", () => q(".rrow.open"), 10000);`,
  report: `await today();
location.hash = "#/report";
await until("the run report", () => q('[data-testid="report"]'), 15000);`,
};

/** Seeds the shared template database (hidden window; intentionally waits on no animation frames). */
export function prepareScript(): string {
  return pageScript(`
${HELPERS}
await today();
press("Enter");
await until("the recommended item", () => q('[data-testid="practice-item"]'));
await answer("1");
press("k");
await until("the card preview", () => q('[data-testid="card-preview"]'), 20000);
await click("#acceptbtn");
await until("the accepted note", () => q('[data-testid="note"]'), 20000);
await startFromSheet("start-skill", "${SKILL}");
await answer("2");
await until("the coach call strip", () => q('[data-act="coach-send"]') && !q('[data-act="coach-send"]').disabled, 30000);
const grant = q('[data-act="consent-grant"]');
if (grant) {
  grant.click();
  await until("the granted consent", () => !q('[data-act="consent-grant"]'), 20000);
}
await startFromSheet("start", "sample");
await answer("1");
location.hash = "#/assess";
await click('[data-act="run-ask"]');
await until("the run form", () => q('#runform input[name="size"]'));
q('#runform input[name="size"]').value = "3";
q('#runform input[name="minutes"]').value = "30";
await click('[data-act="run-start"]');
for (let i = 0; i < 3; i++) {
  const item = await until("assessment item " + (i + 1), () => q('[data-testid="assess-item"]'));
  const position = item.dataset.position;
  await sleep(150);
  press(String(1 + (i % 2)));
  await until("a selected option", () => q('.opt[aria-checked="true"]'));
  press("Enter");
  await until("the next item or the report", () => q('[data-testid="assess-item"]')?.dataset.position !== position || q('[data-testid="report"]'));
}
await until("the run report", () => q('[data-testid="report"]'));
return { prepared: true, granted: !!grant, engine: { userAgent: navigator.userAgent }, viewport: benchViewport(), loaf: benchLoaf };
`);
}

export function shotScript(state: ShotState): string {
  return pageScript(`
${HELPERS}${GUARD_HELPERS}${TITLEBAR_LIBRARY}
const engine = { userAgent: navigator.userAgent };
const readyAt = performance.timeOrigin + performance.now();
const viewport = benchViewport();
const titlebar = TITLEBAR.read();
const guards = await benchRafGuard();
if (guards.visibility !== "visible" || guards.ticks < ${RAF_TICKS}) return { engine, readyAt, viewport, guards, titlebar, loaf: benchLoaf };
if (!(window.mygo && typeof window.mygo.call === "function")) return { engine, readyAt, viewport, guards, titlebar, shots: "no smoke runtime", loaf: benchLoaf };
benchInertPointer();
${DRIVERS[state]}
let file = "";
try {
  file = await benchCapture("${state}");
} catch (error) {
  const message = String((error && error.message) || error);
  return { engine, readyAt, viewport, guards, titlebar, shots: message.includes("not bound") ? "unbound" : "failed", error: message, loaf: benchLoaf };
}
return { engine, readyAt, viewport, guards, titlebar, shots: "captured", file, loaf: benchLoaf };
`);
}

export function timingScript(): string {
  return pageScript(`
${HELPERS}${GUARD_HELPERS}
const engine = { userAgent: navigator.userAgent };
const readyAt = performance.timeOrigin + performance.now();
const viewport = benchViewport();
const guards = await benchRafGuard();
if (guards.visibility !== "visible" || guards.ticks < ${RAF_TICKS}) return { engine, readyAt, viewport, guards };
const metrics = {};
await today();
const frames = [];
let sampling = true;
const sample = (t) => {
  frames.push(t);
  if (sampling) requestAnimationFrame(sample);
};
requestAnimationFrame(sample);
await click('[data-act="sheet"][data-v="pick"]');
const sheet = await until("the practice sheet", () => q('#layer [aria-modal="true"]'));
const sheetBody = sheet.querySelector(".sh-b");
for (let i = 0; i <= 9; i++) {
  if (sheetBody) sheetBody.scrollTop = (sheetBody.scrollHeight * i) / 9;
  await sleep(40);
}
press("Escape");
await until("the closed practice sheet", () => !q('#layer [aria-modal="true"]'));
await startFromSheet("start-skill", "${SKILL}");
await sleep(200);
const card = q(".q-scroll");
for (let i = 0; i <= 9; i++) {
  if (card) card.scrollTop = (card.scrollHeight * i) / 9;
  await sleep(40);
}
sampling = false;
{
  const at = benchNow();
  press("2");
  metrics.answerSelectMs = (await benchWaitAt("a selected option", () => q('.opt[aria-checked="true"]'))) - at;
}
{
  const at = benchNow();
  press("Enter");
  metrics.submitFeedbackMs = (await benchWaitAt("the feedback card", () => q('[data-testid="feedback"]'))) - at;
}
await until("the coach call strip", () => q('[data-act="coach-send"]') && !q('[data-act="coach-send"]').disabled, 30000);
{
  const at = benchNow();
  q('[data-act="coach-send"]').click();
  metrics.coachReplyMs = (await benchWaitAt("the coach reply", () => q('[data-testid="coach-reply"]') || q('[data-testid="coach-failure"]'), 30000)) - at;
}
const rooms = [
  ["report", () => q('[data-testid="report"]')],
  ["anki", () => q('[data-testid="note"]')],
  ["settings", () => q('[data-act="row"]')],
  ["assess", () => q('[data-act="run-ask"]')],
];
for (const [room, alive] of rooms) {
  const at = benchNow();
  location.hash = "#/" + room;
  metrics["roomSwitch." + room] = (await benchWaitAt("the " + room + " room", () => (benchLoading() ? null : alive()), 15000)) - at;
}
return { engine, readyAt, viewport, guards, metrics, durations: benchFrames(frames), loaf: benchLoaf };
`);
}
