import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { startAnkiStub } from "../lib/anki-stub.ts";
import { buildDesktop, removeTree } from "../lib/desktop.ts";
import {
  chatReply,
  cliJson,
  desktopSurface,
  launchPage,
  pageScript,
  SKILL,
  startProviderStub,
  STUB_CREDENTIAL_ENV,
  STUB_MODEL,
  writeStubRegistry,
} from "../lib/desktop-page.ts";
import type { Check } from "../lib/desktop-page.ts";
import { buildCLI } from "../lib/go.ts";
import { arrayField, field, numberField, stringField } from "../lib/json.ts";
import { executable, run, tail } from "../lib/process.ts";
import { resolve } from "../lib/repo.ts";
import { seedReviewedSource } from "../lib/reviewed-source.ts";
import { fail, pass } from "../lib/types.ts";
import type { Gate, GateContext } from "../lib/types.ts";
import { releaseResponse, startUpdateStub } from "../lib/update-stub.ts";
import {
  DRIVE,
  LONG_TITLE,
  MANY_ITEMS,
  MOTION,
  PART_LONG,
  PART_MANY,
  PART_ONE,
  PART_TWO,
  PREPARE,
  viewportGuard,
} from "./desktop-ux-scripts.ts";

/**
 * The visual and interaction quality budget of the desktop window (goal 0012,
 * Q-0012-01). On a database seeded through the CLI and the window itself, it
 * audits each state below in light/dark × zh/en at each size with the in-page
 * library of .harness/lib/ux-page.ts. Every run first proves the library on
 * planted defects. A finding fails the gate unless .harness/waivers/ux-allow.json names
 * it with a reason; an allowlist entry that matches nothing fails too, so the
 * list can only shrink.
 *
 * Each state's primary action is the one visible element marked
 * `data-primary` in the state's root (the open modal layer, else the page).
 */
export const UX_SIZES: ReadonlyArray<readonly [number, number]> = [
  [1280, 800],
  [1440, 844],
];
const ALLOWLIST = ".harness/waivers/ux-allow.json";
const MODES = ["light-zh", "light-en", "dark-zh", "dark-en"];
/** Every state PART_ONE and PART_TWO audit; each must be audited once per mode at each size. */
export const UX_STATES = [
  "today",
  "practice-sheet",
  "shortcut-sheet",
  "practice-independent",
  "hint-gate",
  "feedback-coach",
  "anki-edit",
  "anki-refine",
  "practice-guided",
  "report",
  "report-annotations",
  "anki-notes",
  "settings-row",
  "settings-update-idle",
  "settings-update-newer",
  "settings-update-unavailable",
  "run-form",
  "assess-running",
  "practice-long",
  "anki-long-edit",
  "anki-long",
  "anki-long-phone",
  "consent-long",
  "assess-many",
];

export interface Audited {
  size: string;
  state: string;
  mode: string;
}

/** What the audits left out or did twice: a state skipped silently would otherwise pass. */
export function coverageProblems(audited: Audited[], sizes: string[]): string[] {
  const problems: string[] = [];
  const count = new Map<string, number>();
  for (const entry of audited) {
    const key = `${entry.size} ${entry.state} ${entry.mode}`;
    count.set(key, (count.get(key) ?? 0) + 1);
    if (!UX_STATES.includes(entry.state)) problems.push(`coverage: ${entry.size} audited an undeclared state ${entry.state}`);
  }
  for (const size of sizes) {
    for (const state of UX_STATES) {
      const missing = MODES.filter((mode) => !count.has(`${size} ${state} ${mode}`));
      if (missing.length > 0) problems.push(`coverage: ${size} ${state} was not audited in ${missing.join(", ")}`);
      const twice = MODES.filter((mode) => (count.get(`${size} ${state} ${mode}`) ?? 0) > 1);
      if (twice.length > 0) problems.push(`coverage: ${size} ${state} was audited more than once in ${twice.join(", ")}`);
    }
  }
  return [...new Set(problems)];
}
const COACH_REPLY =
  "Before you look at the key: which word in option C would you check against the passage? In an EXCEPT item three options are supported by the notice.";

interface AllowEntry {
  check: string;
  element: string;
  states?: string[];
  reason: string;
}

export interface Finding {
  check: string;
  el: string;
  state: string;
  mode: string;
  size: string;
  detail: string;
}

function readAllowlist(root: string): { entries: AllowEntry[] } | { error: string } {
  const file = resolve(root, ALLOWLIST);
  if (!existsSync(file)) return { error: `${ALLOWLIST} is missing` };
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { error: `${ALLOWLIST} is not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (numberField(doc, "version") !== 1) return { error: `${ALLOWLIST}: version must be 1` };
  const entries: AllowEntry[] = [];
  for (const [index, entry] of arrayField(doc, "entries").entries()) {
    const check = stringField(entry, "check");
    const element = stringField(entry, "element");
    const reason = stringField(entry, "reason")?.trim();
    const states = field(entry, "states");
    if (!check || !element || !reason) return { error: `${ALLOWLIST}: entry ${index} needs check, element and a reason` };
    if (states !== undefined && !(Array.isArray(states) && states.every((state) => typeof state === "string"))) {
      return { error: `${ALLOWLIST}: entry ${index} states must be a list of state names` };
    }
    entries.push({ check, element, reason, states: states as string[] | undefined });
  }
  return { entries };
}

/** The issue's own detail, one short line. */
function detailOf(issue: unknown): string {
  const rest: Record<string, unknown> = {};
  if (issue !== null && typeof issue === "object") {
    for (const [key, value] of Object.entries(issue)) if (key !== "check" && key !== "el") rest[key] = value;
  }
  const text = JSON.stringify(rest);
  return text === "{}" ? "" : text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

function toFinding(issue: unknown, state: string, mode: string, size: string): Finding {
  return {
    check: stringField(issue, "check") ?? "unknown",
    el: stringField(issue, "el") ?? "",
    state,
    mode,
    size,
    detail: detailOf(issue),
  };
}

/** One audit's title-area record (.harness/lib/ux-page.ts's TITLEBAR.check). */
interface TitlebarRecord {
  /** The four room values, "height/left/right/bottom". */
  key: string;
  hasRoom: boolean;
  marker: boolean;
  counted: number;
  skipped: Array<[string, number]>;
  probe: string;
  why: string;
}

function titlebarRecordOf(value: unknown): TitlebarRecord | null {
  const entry = field(value, "titlebar");
  const room = field(entry, "room");
  const sizes = ["height", "left", "right", "bottom"].map((key) => numberField(room, key));
  const marker = field(entry, "marker");
  if (entry === undefined || typeof marker !== "boolean" || sizes.some((size) => typeof size !== "number")) return null;
  const [height = 0, left = 0, right = 0, bottom = 0] = sizes as number[];
  const skipped: Array<[string, number]> = [];
  const counts = field(entry, "skipped");
  if (counts !== null && typeof counts === "object" && !Array.isArray(counts)) {
    for (const [reason, count] of Object.entries(counts)) skipped.push([reason, typeof count === "number" ? count : 0]);
  }
  const probe = field(entry, "probe");
  return {
    key: [height, left, right, bottom].join("/"),
    hasRoom: height > 0 || left > 0 || right > 0 || bottom > 0,
    marker,
    counted: numberField(entry, "counted") ?? 0,
    skipped,
    probe: Array.isArray(probe) && probe.every((value) => typeof value === "number") ? probe.map((value) => Math.round(value as number)).join(",") : "",
    why: stringField(entry, "why") ?? "",
  };
}

/** What every audit's title-area record adds up to: the gate detail's titlebar segment. */
function titlebarSegment(records: readonly TitlebarRecord[], audits: number): string {
  const rooms = new Map<string, number>();
  const whys = new Map<string, number>();
  const skipped = new Map<string, number>();
  const probes = new Set<string>();
  let markers = 0;
  let counted = 0;
  for (const record of records) {
    if (record.hasRoom) rooms.set(record.key, (rooms.get(record.key) ?? 0) + 1);
    if (record.marker) markers++;
    if (record.why !== "") whys.set(record.why, (whys.get(record.why) ?? 0) + 1);
    counted += record.counted;
    for (const [reason, count] of record.skipped) skipped.set(reason, (skipped.get(reason) ?? 0) + count);
    if (record.probe !== "") probes.add(record.probe);
  }
  const whyText = [...whys].map(([why, count]) => `${count}x ${why}`).join("; ");
  if (rooms.size === 0) {
    return `titlebar: no title bar at ${records.length}/${audits} audits (marker ${markers}/${audits}), the four checks run-and-skipped${whyText ? `: ${whyText}` : ""}`;
  }
  const roomText = [...rooms].map(([key, count]) => `${key} px x${count}`).join("; ");
  const audited = [...rooms.values()].reduce((sum, count) => sum + count, 0);
  const skipText = skipped.size === 0 ? "none" : [...skipped].map(([reason, count]) => `${reason} ${count}`).join(", ");
  return `titlebar: room ${roomText} at ${audited}/${audits} audits, marker ${markers}/${audits}, drag samples ${counted} counted, skipped ${skipText}, probe ${probes.size === 0 ? "none" : [...probes][0]}${whyText ? `; skipped states: ${whyText}` : ""}`;
}

/** One line per check and element, with where it was seen. */
export function findingLines(findings: Finding[]): string[] {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    const key = `${finding.check}\u0000${finding.el}`;
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }
  const unique = (list: string[]) => [...new Set(list)].join(",");
  return [...groups.values()]
    .sort((a, b) => a[0].check.localeCompare(b[0].check) || a[0].el.localeCompare(b[0].el))
    .map((group) => {
      const first = group[0];
      const modes = unique(group.map((entry) => entry.mode));
      return `${first.check} ${first.el} @ ${unique(group.map((entry) => entry.state))} [${unique(group.map((entry) => entry.size))}${modes ? ` ${modes}` : ""}] ${first.detail}`.trim();
    });
}

export interface UxRun {
  /** The harness could not measure: build, seed, launch, viewport or probe failures. */
  problems: string[];
  findings: Finding[];
  /** Findings an allowlist entry covers. */
  allowed: number;
  staleEntries: string[];
  audits: number;
  /** Milliseconds the in-page audits took, summed over every audit. */
  auditMs: number;
  states: number;
  focusChecks: number;
  probes: number;
  /** What the motion probe's capability read allows for the backdrop rows, for the gate's own record. */
  backdrop: string;
  /** The audits' title-area records added up (.harness/lib/ux-page.ts's TITLEBAR). */
  titlebar: string;
  seconds: number;
}

/** The audited launches: PART_ONE, PART_TWO, PART_LONG and PART_MANY. */
export type UxPart = "one" | "two" | "long" | "many";

/**
 * A subset of the audit matrix, for the harness self-test only: the prepare and motion launches and the
 * probes still run, the coverage check does not (the subset is incomplete by design).
 */
export interface UxScope {
  sizes: ReadonlyArray<readonly [number, number]>;
  parts: UxPart[];
}

/** Runs the audit (the whole matrix unless `scope` narrows it) for the desktop-ux gate and its scoped self-test variant. */
export async function runDesktopUx(ctx: GateContext, scope?: UxScope): Promise<UxRun> {
  const started = Date.now();
  const sizes = scope?.sizes ?? UX_SIZES;
  const parts: UxPart[] = scope?.parts ?? ["one", "two", "long", "many"];
  const out: UxRun = { problems: [], findings: [], allowed: 0, staleEntries: [], audits: 0, auditMs: 0, states: 0, focusChecks: 0, probes: 0, backdrop: "", titlebar: "", seconds: 0 };
  const done = () => ({ ...out, seconds: Math.round((Date.now() - started) / 1000) });
  const check: Check = (condition, message) => {
    if (!condition) out.problems.push(message);
    return condition;
  };
  const allow = readAllowlist(ctx.root);
  if ("error" in allow) {
    out.problems.push(allow.error);
    return done();
  }
  // The Updates row must show this same version; P1's Go test ties it to internal/update.Version.
  let appVersion = "";
  try {
    appVersion = stringField(JSON.parse(readFileSync(resolve(ctx.root, "mygo.json"), "utf8")), "version") ?? "";
  } catch (error) {
    out.problems.push(`mygo.json is needed for the version the Updates row shows: ${error instanceof Error ? error.message : String(error)}`);
    return done();
  }
  if (!check(appVersion !== "", "mygo.json carries no version for the Updates row")) return done();

  const temp = mkdtempSync(path.join(tmpdir(), "passquest-desktop-ux-"));
  const provider = startProviderStub();
  provider.respond = () => chatReply(COACH_REPLY);
  const anki = startAnkiStub();
  // The stub stands in for the constant endpoint and takes its path from the Go constant itself.
  const updateStub = startUpdateStub(ctx.root);
  // Every PART_TWO launch clicks the check twice: the first finds v9.9.9 (newer), the second gets
  // a 500 (could not check). The queue cycles, so both sizes walk the same two states.
  updateStub.queue = [() => releaseResponse({ tag: "v9.9.9" }), () => new Response("boom", { status: 500 })];
  try {
    const binary = path.join(temp, executable("passquest-desktop"));
    const build = await buildDesktop(ctx, binary);
    if (!build.ok) {
      out.problems.push(...build.failures);
      return done();
    }
    const cliBuild = await buildCLI(ctx);
    if ("failure" in cliBuild) {
      check(false, `go build ./cmd/passquest failed\n${tail(cliBuild.failure)}`);
      return done();
    }
    const cli = cliBuild.binary;
    const node = await run(executable("node"), ["--version"]);
    if (!check(node.code === 0, `node is required for the coach state: ${node.stderr || node.stdout}`)) return done();

    const registry = path.join(temp, "registry.json");
    writeStubRegistry(registry, provider.endpoint);
    const key = `sk-ux-${randomBytes(12).toString("hex")}`;
    const keyEnv = { [STUB_CREDENTIAL_ENV]: key };
    const template = path.join(temp, "template");
    const templateData = path.join(template, "data");
    mkdirSync(templateData, { recursive: true });
    const database = path.join(templateData, "passquest.sqlite");
    const call = (args: string[]) => cliJson(cli, database, ctx.root, args, { PASSQUEST_PROVIDER_REGISTRY: registry, ...keyEnv });
    // 40 pages: practice in the prepared state spends pages, and a run needs an unseen pool above its floor.
    const source = await seedReviewedSource(call, check, path.join(template, "source"), 40, 4);
    if (!source) return done();
    for (const args of [["model", "test", STUB_MODEL], ["model", "use", STUB_MODEL]]) {
      const result = await call(args);
      if (!check(result.code === 0, `seed: passquest ${args.join(" ")} exit = ${result.code}: ${tail(result.stderr, 4)}`)) return done();
    }
    let launches = 0;
    const launch = async (label: string, dataDir: string, size: readonly [number, number], body: string) => {
      const dir = path.join(temp, label);
      mkdirSync(dir, { recursive: true });
      launches++;
      const launched = await launchPage({
        binary,
        cwd: ctx.root,
        dir,
        label,
        header: `desktop-ux: ${label}`,
        where: `desktop-ux ${label}`,
        script: pageScript(`${viewportGuard(size[0], size[1])}\n${body}`),
        env: {
          PASSQUEST_DESKTOP_DATA: dataDir,
          PASSQUEST_DESKTOP_SECRET_SERVICE: `passquest-ux-${process.pid}-${Date.now()}-${launches}`,
          PASSQUEST_DESKTOP_CONTENT_SIZE: `${size[0]}x${size[1]}`,
          PASSQUEST_PROVIDER_REGISTRY: registry,
          PASSQUEST_ANKI_ENDPOINT: anki.endpoint,
          // Read only because this is a scripted launch (the smoke hook is set); a packaged run
          // can only reach the constant endpoint (goal 0015, Q-0015-06).
          PASSQUEST_DESKTOP_UPDATE_URL: updateStub.endpoint,
          ...keyEnv,
        },
        check,
      });
      if (!launched) return null;
      const precondition = field(launched.value, "precondition");
      if (precondition !== undefined) {
        check(
          false,
          `viewport precondition: ${label} asked for a ${size[0]}x${size[1]} page area and got ${String(numberField(precondition, "width"))}x${String(numberField(precondition, "height"))}; nothing is measured at another size`,
        );
        return null;
      }
      return launched.value;
    };
    const copyTemplate = (label: string, from = templateData) => {
      const dataDir = path.join(temp, label, "data");
      cpSync(from, dataDir, { recursive: true });
      return dataDir;
    };

    if ((await launch("prepare", templateData, UX_SIZES[0], PREPARE)) === null) return done();

    // Planted defects first: a library that misses one cannot vouch for the app.
    const motion = await launch("motion", copyTemplate("motion"), UX_SIZES[0], MOTION);
    if (motion === null) return done();
    const probes = Object.entries((field(motion, "probes") ?? {}) as Record<string, unknown>);
    out.probes = probes.length;
    const missed = probes.filter(([, fired]) => fired !== true).map(([name]) => name);
    if (!check(probes.length > 0 && missed.length === 0, `probes: ${missed.length}/${probes.length} planted defect(s) not reported: ${missed.join(", ")}`)) {
      return done();
    }
    const size0 = `${UX_SIZES[0][0]}x${UX_SIZES[0][1]}`;
    const room = field(motion, "room");
    if (arrayField(room, "transitions").length === 0) {
      out.findings.push({
        check: "room-transition-missing",
        el: `body[data-room] ${String(stringField(room, "before"))} -> ${String(stringField(room, "after"))}`,
        state: "practice-independent -> assess",
        mode: "light-zh",
        size: size0,
        detail: "",
      });
    }
    const entry = field(motion, "entry");
    // The backdrop rides the base's keyframe: the baseline WebKit engines list no ::backdrop animation
    // at all, even for it (CI run 45166530476), so the two backdrop rows are required only where the
    // engine's own reference read reports backdrop animations; a read that is missing requires them.
    const requireBackdrop = field(entry, "backdropReported") !== false;
    out.backdrop = requireBackdrop ? "required" : "not reported by this engine";
    const backdropRows: ReadonlyArray<readonly [string, string, string, string]> = [
      ["sheet", "opacity", "::backdrop", "animation"],
      ["dlg", "opacity", "::backdrop", "animation"],
    ];
    // The sheet's own entry is its keyframe animation (the base's `sheetin`), not a transition (plan Amendment 19).
    const wantedEntry: ReadonlyArray<readonly [string, string, string, string]> = [
      ["sheet", "transform", "", "animation"],
      ["dlg", "opacity", "", "transition"],
      ["dlg", "transform", "", "transition"],
      ...(requireBackdrop ? backdropRows : []),
    ];
    const missingEntry = wantedEntry.filter(
      ([which, property, pseudo, kind]) =>
        !arrayField(entry, which).some(
          (row) =>
            stringField(row, "property") === property &&
            stringField(row, "pseudo") === pseudo &&
            stringField(row, "kind") === kind &&
            (numberField(row, "ms") ?? 0) > 1,
        ),
    );
    if (missingEntry.length > 0) {
      out.findings.push({
        check: "entry-transition-missing",
        el: "dialog.sheet / dialog.dlg",
        state: "today: open sheet and shortcut dialog",
        mode: "light-zh",
        size: size0,
        detail: `no ${missingEntry.map(([which, property, pseudo]) => `${which} ${property}${pseudo}`).join(", ")} after the open`,
      });
    }
    for (const issue of arrayField(motion, "motion")) {
      out.findings.push(toFinding(issue, `reduced:${String(stringField(issue, "at"))}`, "light-zh", size0));
    }

    // The long and many sources are seeded after the motion launch, and only for the parts that read
    // them: a run whose first launches fail spends no seeding on them.
    // The long question's own database: one reviewed page with one long question tagged with the
    // scoring skill; after its guided walkthrough and one skill attempt the recommendation opens it.
    const longTemplate = path.join(temp, "long-template");
    const longData = path.join(longTemplate, "data");
    if (parts.includes("long")) {
      mkdirSync(longData, { recursive: true });
      const longCall = (args: string[]) => cliJson(cli, path.join(longData, "passquest.sqlite"), ctx.root, args, {});
      if (!(await seedReviewedSource(longCall, check, path.join(longTemplate, "source"), 1, 1, true))) return done();
      for (const args of [["tactic", "practice", SKILL, "--stage", "guided", "--answer", "A"], ["skill", "practice", SKILL, "--answer", "A"]]) {
        const result = await longCall(args);
        if (!check(result.code === 0, `seed: passquest ${args.join(" ")} exit = ${result.code}: ${tail(result.stderr, 4)}`)) return done();
      }
    }

    // The many-item source's own database: a page of MANY_ITEMS long questions and a page of one under a
    // long title, and a note drafted from one attempt.
    const manyTemplate = path.join(temp, "many-template");
    const manyData = path.join(manyTemplate, "data");
    if (parts.includes("many")) {
      mkdirSync(manyData, { recursive: true });
      const manyCall = (args: string[]) => cliJson(cli, path.join(manyData, "passquest.sqlite"), ctx.root, args, {});
      const manySource = await seedReviewedSource(manyCall, check, path.join(manyTemplate, "source"), 2, MANY_ITEMS, true, LONG_TITLE);
      if (!manySource) return done();
      // The note's attempt is on page 2: a practised passage leaves the pool, and page 1 keeps all its items.
      const practiced = await manyCall(["practice", "--source", manySource, "--page", "2", "--question", "p02-q1", "--answer", "A"]);
      const attempt = numberField(field(practiced.doc, "attempt"), "id");
      if (!check(practiced.code === 0 && attempt !== undefined, `seed: passquest practice p02-q1 exit = ${practiced.code}: ${tail(practiced.stderr, 4)}`)) return done();
      const proposed = await manyCall(["note", "propose", "--attempt", String(attempt)]);
      if (!check(proposed.code === 0, `seed: passquest note propose exit = ${proposed.code}: ${tail(proposed.stderr, 4)}`)) return done();
    }

    const states = new Set<string>();
    const audited: Audited[] = [];
    const titlebarRecords: TitlebarRecord[] = [];
    const audits = ([["one", PART_ONE, templateData], ["two", PART_TWO, templateData], ["long", PART_LONG, longData], ["many", PART_MANY, manyData]] as const).filter(
      ([part]) => parts.includes(part),
    );
    for (const size of sizes) {
      const sizeName = `${size[0]}x${size[1]}`;
      for (const [part, body, from] of audits) {
        const label = `audit-${sizeName}-${part}`;
        const checksAsked = updateStub.requests.length;
        const value = await launch(label, copyTemplate(label, from), size, `${DRIVE}\n${body}`);
        if (value === null) return done();
        if (part === "two") {
          // The stub's two answers are what the row rendered: both clicks reached the override,
          // on the constant endpoint's own path, rather than a state fabricated in the page.
          const asked = updateStub.requests.slice(checksAsked);
          check(
            asked.length === 2 && asked.every((request) => request.path === updateStub.path),
            `${label}: the stub answered ${asked.length} update check(s) at ${asked.map((request) => request.path).join(", ")}, want 2 at ${updateStub.path}`,
          );
          const shown = stringField(value, "shownVersion");
          check(shown === appVersion, `${label}: the Updates row shows version ${JSON.stringify(shown)}, want mygo.json's ${JSON.stringify(appVersion)}`);
          // The row's one-line disclosure names the endpoint the check contacts: it is the
          // learner-facing copy of the single request, so its loss must not pass quietly.
          const disclosure = stringField(value, "disclosureText") ?? "";
          check(disclosure.includes("api.github.com"), `${label}: the Updates row's disclosure does not name api.github.com: ${JSON.stringify(disclosure)}`);
        }
        for (const result of arrayField(value, "results")) {
          const state = stringField(result, "state") ?? "?";
          const mode = stringField(result, "mode") ?? "?";
          states.add(state);
          audited.push({ size: sizeName, state, mode });
          out.audits++;
          out.auditMs += numberField(result, "ms") ?? 0;
          check(stringField(result, "shown") === mode, `${label}: ${state} was audited as ${String(stringField(result, "shown"))}, not ${mode}`);
          const titlebar = titlebarRecordOf(result);
          check(titlebar !== null, `${label}: ${state} ${mode} carried no title-area record (the ux library's TITLEBAR.check)`);
          if (titlebar) titlebarRecords.push(titlebar);
          for (const issue of arrayField(result, "issues")) out.findings.push(toFinding(issue, state, mode, sizeName));
        }
        for (const issue of arrayField(value, "focus")) {
          out.findings.push(toFinding(issue, "navigation", "light-zh", sizeName));
        }
        out.focusChecks += numberField(value, "checked") ?? 0;
      }
    }
    out.states = states.size;
    out.titlebar = titlebarSegment(titlebarRecords, out.audits);
    if (!scope) out.problems.push(...coverageProblems(audited, UX_SIZES.map((size) => `${size[0]}x${size[1]}`)));

    const used = new Set<number>();
    out.findings = out.findings.filter((finding) => {
      const index = allow.entries.findIndex(
        (entry) => entry.check === finding.check && entry.element === finding.el && (!entry.states || entry.states.includes(finding.state)),
      );
      if (index < 0) return true;
      used.add(index);
      out.allowed++;
      return false;
    });
    // A scoped run sees only part of the matrix, so an entry it does not use may match elsewhere.
    if (!scope) out.staleEntries = allow.entries.filter((_, index) => !used.has(index)).map((entry) => `${entry.check} ${entry.element}`);
    return done();
  } finally {
    provider.stop();
    anki.stop();
    updateStub.stop();
    await removeTree(temp);
  }
}

/** The desktop-ux gate; `scope` narrows the matrix for the harness self-test, index.ts runs the whole one. */
export function makeDesktopUxGate(scope?: UxScope): Gate {
  return {
    id: "desktop-ux",
    title: "desktop ux",
    async run(ctx) {
      const surface = desktopSurface(ctx);
      if (surface) return surface;
      const result = await runDesktopUx(ctx, scope);
      if (result.problems.length > 0) return fail(result.problems, `${result.seconds}s`);
      const counts = new Map<string, number>();
      for (const finding of result.findings) counts.set(finding.check, (counts.get(finding.check) ?? 0) + 1);
      const lines = findingLines(result.findings);
      const failures = [
        ...(result.findings.length > 0
          ? [`${result.findings.length} finding(s), ${lines.length} distinct: ${[...counts].map(([name, count]) => `${name} ${count}`).join(", ")}`]
          : []),
        ...lines,
        ...result.staleEntries.map((entry) => `${ALLOWLIST}: entry matches nothing (remove it): ${entry}`),
      ];
      const detail = `${result.audits} audits over ${result.states} states × ${MODES.length} modes × ${(scope?.sizes ?? UX_SIZES).length} sizes, ${result.probes} probes, ${result.focusChecks} focus checks, ${result.allowed} allowed, ${result.auditMs} ms in audits, ${result.seconds}s${result.backdrop ? `, backdrop rows ${result.backdrop}` : ""}${result.titlebar ? `, ${result.titlebar}` : ""}`;
      if (failures.length > 0) return fail(failures, detail);
      return pass(detail);
    },
  };
}

export const desktopUx: Gate = makeDesktopUxGate();
