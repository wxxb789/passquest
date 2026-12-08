import { SKILL, STUB_PROVIDER } from "../lib/desktop-page.ts";
import { TITLEBAR_LIBRARY, UX_LIBRARY } from "../lib/ux-page.ts";

/** The short lines of the long card's Back (anki-long). */
const LONG_BACK_LINES = 50;
/** The question of the long source (seeded on its own database). */
const LONG_QUESTION = "p01-q1";
/** The long questions on the first page of the many-item source (five rows in the run's navigator). */
export const MANY_ITEMS = 100;
/** Self-authored long import title (import titles have no length cap in internal/source/import.go). */
export const LONG_TITLE = `Long title ${"of a self-authored placeholder notice about library opening hours ".repeat(10)}`.slice(0, 600);

/** Fails the launch's script unless the page area is exactly the size asked for (Q-0012-05). */
export function viewportGuard(width: number, height: number): string {
  return `
{
  const deadline = Date.now() + 3000;
  while ((innerWidth !== ${width} || innerHeight !== ${height}) && Date.now() < deadline) await sleep(100);
  if (innerWidth !== ${width} || innerHeight !== ${height}) return { precondition: { width: innerWidth, height: innerHeight } };
}
${UX_LIBRARY}
${TITLEBAR_LIBRARY}
`;
}

/** Creates what the audited states show: answered attempts, an accepted note and a finished run. */
export const PREPARE = `
await today();
press("Enter");
await answer("1");
press("k");
await until("the card preview", () => q('[data-testid="card-preview"]'), 20000);
await click("#acceptbtn");
await until("the accepted note", () => q('[data-testid="note"]'), 20000);
await today();
press("Enter");
await answer("2");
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
return { report: data('[data-testid="report"]').run ?? null };
`;

/**
 * State audits share these helpers. Animations are settled so colours are
 * final; each state is audited in the four modes and left in light/zh.
 * Focus checks record where focus went after a scripted action.
 */
export const DRIVE = `
const settle = document.createElement("style");
settle.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}";
document.head.append(settle);
const MODES = [["light", "zh"], ["light", "en"], ["dark", "zh"], ["dark", "en"]];
const results = [];
const focus = [];
let checked = 0;
const applyMode = (theme, lang) => {
  if (document.documentElement.dataset.theme !== theme) q('[data-act="theme"]').click();
  if (document.documentElement.lang !== (lang === "zh" ? "zh-CN" : "en")) q('[data-act="lang"][data-v="' + lang + '"]').click();
};
const setMode = async (theme, lang) => {
  applyMode(theme, lang);
  await sleep(120);
};
const loading = () => q('#stage [aria-busy="true"]');
// A probe that has held for a while with no loading card: a render that a pending load is
// about to replace does not count. Resolves to the probe's latest value.
const steady = (what, probe, holdMs = 500) => {
  let since = 0;
  return until(what + " to settle", () => {
    const value = loading() ? null : probe();
    if (!value) {
      since = 0;
      return null;
    }
    since ||= Date.now();
    return Date.now() - since >= holdMs ? value : null;
  });
};
const each = async (state, withPrimary) => {
  await steady(state + " without a loading card", () => true, 0);
  for (const [theme, lang] of MODES) {
    await setMode(theme, lang);
    const audit = UX.audit(state);
    const titlebar = TITLEBAR.check();
    const issues = (withPrimary ? audit.issues.concat(UX.primary()) : audit.issues).concat(titlebar.issues);
    const html = document.documentElement;
    results.push({ state, mode: theme + "-" + lang, shown: html.dataset.theme + "-" + (html.lang === "en" ? "en" : html.lang === "zh-CN" ? "zh" : html.lang), issues, ms: audit.ms, titlebar });
  }
  await setMode("light", "zh");
};
const lost = () => !document.activeElement || document.activeElement === document.body || document.activeElement === document.documentElement;
const after = (action) => {
  checked++;
  if (lost()) focus.push({ check: "focus-lost", el: action });
};
const layerOpen = () => {
  const modal = q('#layer [aria-modal="true"]');
  return modal && UX.visible(modal);
};
const openDialog = async (name, opener, open) => {
  if (opener) opener.focus();
  open();
  await until(name, layerOpen, 10000);
  await sleep(150);
  checked++;
  if (!q("#layer").contains(document.activeElement)) focus.push({ check: "dialog-focus-outside", el: name, active: UX.path(document.activeElement) });
  return opener ? UX.path(opener) : null;
};
const closeDialog = async (name, openerPath) => {
  press("Escape");
  await until(name + " to close", () => !layerOpen(), 5000);
  await sleep(150);
  checked++;
  if (lost()) focus.push({ check: "dialog-focus-lost", el: name });
  else if (openerPath && UX.path(document.activeElement) !== openerPath) focus.push({ check: "dialog-focus-not-restored", el: name, active: UX.path(document.activeElement) });
};
// A modal dialog's backdrop hit-tests to the dialog itself, so the click that used to land on
// div.scrim[data-act="close"] now lands on the dialog at the same point, outside its border box.
const outsidePoint = (el) => {
  const r = el.getBoundingClientRect();
  const vw = innerWidth;
  const vh = innerHeight;
  const candidates = [[r.left / 2, r.top / 2], [(r.right + vw) / 2, r.top / 2], [r.left / 2, vh - 4], [(r.right + vw) / 2, vh - 4]];
  let fallback = null;
  for (const [x, y] of candidates) {
    if (x < 2 || y < 2 || x > vw - 2 || y > vh - 2) continue;
    const hit = document.elementFromPoint(x, y);
    if (!hit || (hit !== el && el.contains(hit))) continue;
    const point = { x: Math.round(x), y: Math.round(y), hit: hit, path: UX.path(hit) };
    if (hit === el) return point;
    fallback = fallback || point;
  }
  return fallback;
};
const dismissOutside = async (name, openerPath) => {
  const el = q('#layer [aria-modal="true"]');
  checked++;
  const point = el ? outsidePoint(el) : null;
  if (!point) {
    focus.push({ check: "outside-click-no-point", el: name, layer: !!el });
    return;
  }
  // detail 1 = a real pointer click; the dialog's dismissal ignores scripted clicks (detail 0).
  point.hit.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: point.x, clientY: point.y, detail: 1 }));
  const deadline = Date.now() + 4000;
  while (layerOpen() && Date.now() < deadline) await sleep(50);
  await sleep(150);
  if (layerOpen()) {
    focus.push({ check: "outside-click-not-closing", el: name, at: point.x + "," + point.y, hit: point.path });
    press("Escape");
    await until(name + " to close after the outside click", () => !layerOpen(), 5000);
    return;
  }
  checked++;
  if (lost()) focus.push({ check: "dialog-focus-lost", el: name });
  else if (openerPath && UX.path(document.activeElement) !== openerPath) focus.push({ check: "dialog-focus-not-restored", el: name, active: UX.path(document.activeElement) });
};
let opener = null;
let back = null;
// No settle here: each part waits for its first state, and each() settles every mode before it audits.
applyMode("light", "zh");
`;

/** Today, sheets, independent practice, hint gate, feedback with coach, Anki edit/refine, and long-Back cards. */
export const PART_ONE = `
await today();
await each("today", true);
opener = q('[data-act="sheet"][data-v="pick"]');
back = await openDialog("practice sheet", opener, () => opener.click());
await each("practice-sheet", true);
await closeDialog("practice sheet", back);
await openDialog("shortcut sheet", null, () => press("?"));
await each("shortcut-sheet", true);
await closeDialog("shortcut sheet", null);
opener = q('[data-act="sheet"][data-v="pick"]');
back = await openDialog("practice sheet", opener, () => opener.click());
await dismissOutside("practice sheet", back);
await openDialog("shortcut sheet", null, () => press("?"));
await dismissOutside("shortcut sheet", null);
opener = q('[data-act="sheet"][data-v="pick"]');
await openDialog("practice sheet", opener, () => opener.click());
await click('#layer [data-act="start-skill"][data-v="${SKILL}"]');
await until("an independent item", () => q('[data-testid="practice-item"]'));
await sleep(250);
after("start from the practice sheet");
await each("practice-independent", true);
opener = await until("the hint button", () => q('[data-act="hint"]'), 5000);
back = await openDialog("hint gate", opener, () => opener.click());
await each("hint-gate", false);
await closeDialog("hint gate", back);
press("2");
await until("a selected option", () => q('.opt[aria-checked="true"]'));
press("Enter");
await until("the feedback card", () => q('[data-testid="feedback"]'));
await sleep(250);
after("submit an answer");
await until("the coach preview", () => q('[data-act="coach-send"]') && !q('[data-act="coach-send"]').disabled, 20000);
q('[data-act="coach-send"]').click();
await until("the coach reply", () => q('[data-testid="coach-reply"]') || q('[data-testid="coach-failure"]'), 30000);
await sleep(200);
await each("feedback-coach", true);
press("k");
await until("the card preview", () => q('[data-testid="card-preview"]'), 20000);
await sleep(250);
after("propose a note");
press("e");
await until("the note editor", () => q('[data-field="front"]'));
await sleep(200);
await each("anki-edit", true);
await click('.esheet [data-act="refine"]');
await steady("the refine preview", () => q('.es-refine [data-act="refine-send"]:not([disabled])'));
after("open the refine panel");
await each("anki-refine", true);
await click('[data-act="refine-close"]');
await until("the closed refine panel", () => !q('[data-testid="refine"]'));
const preview = () => q('[data-testid="card-preview"]');
const shown = preview().dataset.sha;
const backField = q('[data-field="back"]');
backField.value = Array.from({ length: ${LONG_BACK_LINES} }, (_, i) => "Line " + (i + 1) + ".").join("\\n");
backField.dispatchEvent(new Event("input", { bubbles: true }));
await until("the long card's preview", () => preview() && preview().dataset.sha !== shown, 20000);
const answerFrame = () => q('[data-testid="card-frame"][data-side="answer"]');
await steady("the long answer frame fitted in the editor", () => q(".esheet") && answerFrame() && answerFrame().clientHeight > 900);
await each("anki-long-edit", true);
const table = q("#preview");
table.scrollTop = table.scrollHeight;
const under = answerFrame().getBoundingClientRect().bottom - q(".esheet").getBoundingClientRect().top;
checked++;
if (under > 1) focus.push({ check: "card-end-under-sheet", el: UX.path(answerFrame()), under: Math.round(under) });
table.scrollTop = 0;
await click('.esheet [data-act="edit"]');
await steady("the long answer frame fitted", () => !q(".esheet") && answerFrame() && answerFrame().clientWidth > 300 && answerFrame().clientHeight > 900);
await each("anki-long", true);
await click('[data-act="cwidth"][data-v="phone"]');
await steady("the long answer frame at phone width", () => answerFrame() && answerFrame().clientWidth <= 300 && answerFrame().clientHeight > 900);
await each("anki-long-phone", true);
return { results, focus, checked };
`;

/** Recommended/guided practice, report + annotations, Anki notes, Settings + Updates row, dock, run form, active run. */
export const PART_TWO = `
await today();
press("Enter");
await until("the recommended item", () => q('[data-testid="practice-item"]'));
await sleep(250);
after("Enter on Today");
await answer("1");
await sleep(250);
after("submit an answer");
press("n");
await until("the next item", () => q('[data-testid="practice-item"]') || q('[data-testid="hero"]'));
await sleep(250);
after("Next on feedback");
if (q('[data-testid="practice-item"]')) await answer("1");
await startFromSheet("start-tactic", "${SKILL}|guided");
await sleep(250);
after("start a guided item");
await each("practice-guided", true);
location.hash = "#/report";
await steady("the run report", () => q('[data-testid="report"]') && q('[data-act="sheet"][data-v="ann"]'));
await each("report", true);
opener = await steady("the annotations button", () => q('[data-act="sheet"][data-v="ann"]'));
back = await openDialog("annotation sheet", opener, () => opener.click());
await click('#layer [data-act="ann"]');
await sleep(250);
await each("report-annotations", true);
await closeDialog("annotation sheet", back);
location.hash = "#/anki";
await steady("the notes list", () => q('[data-testid="note"]') && !q('[data-testid="anki"][data-draft]') && q('[data-act="push"]'));
await each("anki-notes", true);
location.hash = "#/settings";
opener = await steady("the provider rows", () => q('[data-act="row"][data-v="${STUB_PROVIDER}"]'));
opener.focus();
opener.click();
await steady("the expanded row", () => q(".rrow.open"));
after("expand a provider row");
await each("settings-row", true);
// "updates:" ends in ":" (views/settings.ts UPDATE_ROW_KEY), which no provider id can equal.
opener = await steady("the update row", () => q('[data-act="row"][data-v="updates:"]'));
opener.focus();
opener.click();
await steady("the expanded update row", () => q('[data-testid="update-row"].open') && q('[data-act="update-check"]:not([disabled])'));
after("expand the update row");
await each("settings-update-idle", true);
await click('[data-act="update-check"]');
await steady("the newer state", () => q('[data-update-state="newer"]'));
after("check for updates");
await each("settings-update-newer", true);
await click('[data-act="update-check"]');
await steady("the unavailable state", () => q('[data-update-state="unavailable"]'));
after("check for updates again");
await each("settings-update-unavailable", true);
const shownVersion = q('[data-testid="update-row"] .model').textContent.trim();
const disclosureText = q('[data-testid="update-disclosure"]')?.textContent ?? "";
for (const href of all(".dock a[href]").map((link) => link.getAttribute("href"))) {
  const link = q('.dock a[href="' + href + '"]');
  link.focus();
  link.click();
  await sleep(300);
  after("dock " + href);
}
location.hash = "#/assess";
await until("the run button", () => q('[data-act="run-ask"]'));
await sleep(200);
opener = q('[data-act="run-ask"]');
back = await openDialog("run form", opener, () => opener.click());
await each("run-form", true);
await closeDialog("run form", back);
await click('[data-act="run-ask"]');
await until("the run form", () => q('#runform input[name="size"]'));
q('#runform input[name="size"]').value = "3";
q('#runform input[name="minutes"]').value = "30";
await click('[data-act="run-start"]');
await until("the first assessment item", () => q('[data-testid="assess-item"]'));
await sleep(250);
after("start a run");
await each("assess-running", true);
return { results, focus, checked, shownVersion, disclosureText };
`;

/** Long imported question opened by recommendation; checks Submit in view and keyboard scroll to last option. */
export const PART_LONG = `
await today();
press("Enter");
const item = await until("the long imported item", () => q('[data-testid="practice-item"]'));
if (item.dataset.question !== "${LONG_QUESTION}") throw new Error("the recommendation opened " + item.dataset.question + ", not the long question");
await sleep(250);
after("Enter on Today");
await each("practice-long", true);
const last = all(".opt").pop();
press(last.dataset.v);
await until("the last option to be selected", () => last.getAttribute("aria-checked") === "true");
await sleep(150);
checked++;
const hidden = UX.hidden(last);
if (hidden) focus.push(Object.assign({ check: "chosen-option-hidden", el: UX.path(last) }, hidden));
return { results, focus, checked };
`;

/** 100-item long-title source: every-provider consent dialog and 5-row assessment navigator. */
export const PART_MANY = `
location.hash = "#/anki";
opener = await steady("the every-provider grant", () => q('[data-testid="preview-error"] [data-act="consent-all-ask"]:not([disabled])'));
back = await openDialog("consent dialog", opener, () => opener.click());
await steady("the dialog with the source title", () => q('#layer [data-testid="consent-scope"]') && q("#dca") && q("#dca").textContent.includes("Long title"));
await each("consent-long", false);
await closeDialog("consent dialog", back);
location.hash = "#/assess";
await click('[data-act="run-ask"]');
await until("the run form", () => q('#runform input[name="size"]'));
q('#runform input[name="size"]').value = "${MANY_ITEMS}";
q('#runform input[name="minutes"]').value = "1440";
await click('[data-act="run-start"]');
await steady("the first item of the long run", () => q('[data-testid="assess-item"]') && all('[data-testid="navigator"] .cells .cell').length > 80);
after("start a long run");
await each("assess-many", true);
return { results, focus, checked };
`;

/** Planted-defect probes, entry/room transitions under no-preference, and zero-motion under reduced motion. */
export const MOTION = `
await today();
const probes = await UX.probes(q('[data-testid="hero"]'));
UX.emulateNoPreference();
const entry = { backdropReported: UX.backdropReported() };
q('[data-act="sheet"][data-v="pick"]').click();
entry.sheet = UX.entryMotion(q('#layer dialog[open]'));
press("Escape");
await until("the closed entry sheet", () => !q('#layer [aria-modal="true"]'), 5000);
press("?");
entry.dlg = UX.entryMotion(q('#layer dialog[open]'));
press("Escape");
await until("the closed entry dialog", () => !q('#layer [aria-modal="true"]'), 5000);
await startFromSheet("start-skill", "${SKILL}");
// Set aside already-running animations by identity: in hidden WebKit windows CSS animations stay suspended.
const earlier = new Set(document.getAnimations());
const before = document.body.dataset.room;
location.hash = "#/assess";
await until("the assessment room", () => document.body.dataset.room !== before, 5000);
const room = { before, after: document.body.dataset.room, transitions: UX.roomTransitions(earlier) };
for (const a of document.getAnimations()) if (a.transitionProperty && a.playState === "running") a.finish();
UX.emulateReducedMotion();
const motion = [];
const snap = async (label) => {
  motion.push(...UX.transitionReport(label));
  await sleep(60);
  motion.push(...UX.motionReport(label), ...UX.transitionReport(label + " later"));
};
await today();
await snap("today");
q('[data-act="theme"]').click();
await snap("theme");
q('[data-act="theme"]').click();
await snap("theme back");
q('[data-act="sheet"][data-v="pick"]').click();
await snap("open sheet");
press("Escape");
await snap("close sheet");
press("Enter");
await until("a practice item", () => q('[data-testid="practice-item"]'));
await snap("practice");
press("1");
await until("a selected option", () => q('.opt[aria-checked="true"]'));
await snap("select");
press("Enter");
await until("the feedback card", () => q('[data-testid="feedback"]'));
await snap("feedback");
for (const route of ["report", "anki", "settings", "assess"]) {
  location.hash = "#/" + route;
  await sleep(300);
  await snap(route);
}
return { probes, room, entry, motion };
`;
