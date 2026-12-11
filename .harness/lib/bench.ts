import path from "node:path";

import { field, numberField, stringField } from "./json.ts";
import { RAF_BUDGET_MS, RAF_TICKS, SHOT_STATES } from "./bench-scripts.ts";
import {
  readGuards,
  readLoaf,
  readTitlebar,
  readViewport,
} from "./bench-shots.ts";
import type { GuardReading, LoafReading, ShotLaunchReading, ViewportReading } from "./bench-shots.ts";

export {
  CONTENT_HEIGHT,
  CONTENT_SIZE,
  CONTENT_WIDTH,
  prepareScript,
  RAF_BUDGET_MS,
  RAF_TICKS,
  SHOT_STATES,
  shotScript,
  timingScript,
} from "./bench-scripts.ts";
export type { ShotState } from "./bench-scripts.ts";
export {
  allowScope,
  compareShots,
  loafTotals,
  pngSize,
  readGuards,
  readLoaf,
  readTitlebar,
  readViewport,
  readVisualAllowlist,
  sameGeometry,
  shotStateOf,
  viewportProblems,
  VISUAL_ALLOWLIST,
  visualFindings,
} from "./bench-shots.ts";
export type {
  AllowOS,
  BuiltFile,
  GuardReading,
  LoafReading,
  LoafTotals,
  PixelSize,
  RunOS,
  ShotGeometry,
  ShotLaunchReading,
  ShotRecord,
  ShotRow,
  ShotTally,
  TitlebarReading,
  ViewportReading,
  VisualAllowEntry,
} from "./bench-shots.ts";

export const DEFAULT_SAMPLES = 9;
export const DEFAULT_WARMUP = 2;
/** One measurement plus two re-measures, the most a job re-measures inside itself (an unreadable same-build pair and a short frame sample each cost one attempt): the archived comparison records' own `seconds` read 378..533 for the 69-launch job (17 jobs, Windows and macOS), one extra attempt is 40 of those launches, and the workflow's 60-minute timeout holds three attempts. */
export const MAX_MEASURE_ATTEMPTS = 3;
/** Fewer frame durations than this cannot support a frame statistic: the sample is not readable. */
export const MIN_FRAME_DURATIONS = 20;
export const MEDIAN_GAP_FRACTION = 0.05;
export const MEDIAN_GAP_FLOOR_MS = 5;
const FLOOR_SOURCES = ["5ms", "5%", "control IQR"] as const;
export type FloorSource = (typeof FLOOR_SOURCES)[number];
export const VERDICT_RULE = `head Q1 > base Q3 and the median gap >= the floor = max(${MEDIAN_GAP_FLOOR_MS} ms, ${
  MEDIAN_GAP_FRACTION * 100
}% of the base median, the larger of the two control-pair sides' IQRs (q3 - q1)) where the metric has control-pair samples, and max(${MEDIAN_GAP_FLOOR_MS} ms, ${
  MEDIAN_GAP_FRACTION * 100
}% of the base median) where it has none; every verdict names its floor and which term set it (${FLOOR_SOURCES.join(", ")})`;
export const GUARD_RULE = `document.visibilityState === "visible" and ${RAF_TICKS} requestAnimationFrame ticks within ${RAF_BUDGET_MS} ms`;
/** Why the one prepare launch carries no guard reading: it measures nothing, and its hidden window's page draws no frames on macOS and Linux (mygo@v0.10.0 page.go: ThrottlingOff), where a wait on an animation frame never finishes. */
export const PREPARE_GUARDS_WHY =
  "the prepare launch is not measured and its window is hidden; a hidden window's page draws no frames on macOS and Linux (mygo@v0.10.0 page.go, ThrottlingOff), so its script waits on no animation frame";

export const PAGE_METRICS = [
  "answerSelectMs",
  "submitFeedbackMs",
  "coachReplyMs",
  "roomSwitch.report",
  "roomSwitch.anki",
  "roomSwitch.settings",
  "roomSwitch.assess",
] as const;
export const READY_METRIC = "readyMs";
export const TIMING_METRICS = [READY_METRIC, ...PAGE_METRICS] as const;
export const FRAME_METRICS = ["frames.median", "frames.p95", "frames.longest"] as const;
export const BUNDLE_METRICS = ["bundle.mainJs", "bundle.mainCss"] as const;
export const METRIC_ROWS = [...TIMING_METRICS, ...FRAME_METRICS, ...BUNDLE_METRICS] as const;

export interface BenchOptions {
  mode: "compare" | "smoke" | "self-check" | "help" | "error";
  aRoot: string;
  bRoot: string;
  root: string;
  out: string;
  shots: string;
  label: string;
  branch: string;
  samples: number;
  warmup: number;
  error: string;
}

export const USAGE = `Run the frontend bench on two built trees, or one tree's render smoke.

  bun .harness/tools/frontend-bench.ts --self-check
  bun .harness/tools/frontend-bench.ts --a-root <dir> --b-root <dir> --out <file> [--shots <dir>] \\
      [--samples ${DEFAULT_SAMPLES}] [--warmup ${DEFAULT_WARMUP}] [--label <text>] [--branch <name>]
  bun .harness/tools/frontend-bench.ts --root <dir> --smoke --out <file> [--shots <dir>]

  --a-root <dir>   the base tree (A), checked out beside the tree the tool runs from
  --b-root <dir>   the tree under test (B); the tool builds both trees with the harness of the tree it runs from
  --root <dir>     one tree: --smoke launches a visible window per state and needs no comparison
  --out <file>     the JSON record (always written, also on a failed run)
  --shots <dir>    where the state screenshots go; default <out's dir>/shots; must not exist or be empty
  --samples <n>    measured launches per build per metric (default ${DEFAULT_SAMPLES})
  --warmup <n>     discarded launches per build before the measured ones (default ${DEFAULT_WARMUP})
  --label <text>   what the record says this run was (the workflow passes its refs)
  --branch <name>  the head branch this run's shots were made on (the workflow passes the pull
                   request's ref; a dispatch passes none): an allowlist entry scoped to another
                   branch, or to any branch when this is absent, neither allows a difference nor
                   reads as stale
  --self-check     run the argument, spread, verdict, guard, launch and shot cases over fixtures
  --help           this text

The same-build control pair is measured on the B tree after the comparison: two interleaved sets of
--samples launches of one build, the noise floor every verdict is read against (${VERDICT_RULE}).
When A and B are the same commit the A/B columns are themselves two interleaved sets of one build,
and the record says so instead of launching a third pair.
A measurement attempt whose same-build pair reads worse is discarded, not failed: the tool measures
again inside the same job — fresh A, B and control launches for every metric under the same protocol,
up to ${MAX_MEASURE_ATTEMPTS - 1} extra attempts, the same rules on every OS — and the verdict is the
first attempt whose pair reads ok. A readable attempt's WORSE verdict is final and is never
re-measured away; when every attempt's pair reads worse the run fails as before. A warm-up or
measured launch whose page returns fewer than ${MIN_FRAME_DURATIONS} frame durations is read the same way:
the attempt is not readable and is re-measured inside the same bound, and when no attempt supplies
a complete sample for the verdict the run fails with each attempt's outcome and observed count
instead of lowering the minimum. Every attempt's numbers and why a discarded one was discarded are
in the log and the record's attempts block.
Exit codes: 0 every build, launch, guard and verdict passed, 1 a failure (the record lists it), 2
usage.`;

function optionError(options: BenchOptions, error: string): BenchOptions {
  return { ...options, mode: "error", error };
}

function takeValue(argv: readonly string[], index: number): { value: string; next: number } | null {
  const next = argv[index + 1];
  if (next === undefined || next === "" || next.startsWith("--")) return null;
  return { value: next, next: index + 1 };
}

function parseCount(options: BenchOptions, arg: string, raw: string | null, minimum: number): number | BenchOptions {
  const count = raw === null ? Number.NaN : Number(raw);
  if (!Number.isInteger(count) || count < minimum || count > 99) {
    return optionError(options, `${arg} ${raw ?? ""} is not a whole count between ${minimum} and 99`);
  }
  return count;
}

export function parseBenchArgs(argv: readonly string[]): BenchOptions {
  let options: BenchOptions = {
    mode: "compare",
    aRoot: "",
    bRoot: "",
    root: "",
    out: "",
    shots: "",
    label: "",
    branch: "",
    samples: DEFAULT_SAMPLES,
    warmup: DEFAULT_WARMUP,
    error: "",
  };
  let smoke = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    const taken = takeValue(argv, index);
    const value = (): string | null => {
      if (taken) index = taken.next;
      return taken?.value ?? null;
    };
    switch (arg) {
      case "--a-root":
      case "--b-root":
      case "--root":
      case "--out":
      case "--shots":
      case "--label":
      case "--branch": {
        const raw = value();
        if (raw === null) return optionError(options, `${arg} needs a value`);
        if (arg === "--a-root") options = { ...options, aRoot: raw };
        else if (arg === "--b-root") options = { ...options, bRoot: raw };
        else if (arg === "--root") options = { ...options, root: raw };
        else if (arg === "--out") options = { ...options, out: raw };
        else if (arg === "--shots") options = { ...options, shots: raw };
        else if (arg === "--label") options = { ...options, label: raw };
        else options = { ...options, branch: raw };
        break;
      }
      case "--samples": {
        const count = parseCount(options, arg, value(), 1);
        if (typeof count !== "number") return count;
        options = { ...options, samples: count };
        break;
      }
      case "--warmup": {
        const count = parseCount(options, arg, value(), 0);
        if (typeof count !== "number") return count;
        options = { ...options, warmup: count };
        break;
      }
      case "--smoke":
        smoke = true;
        break;
      case "--self-check":
        return { ...options, mode: "self-check" };
      case "--help":
      case "-h":
        return { ...options, mode: "help" };
      default:
        return optionError(options, `unknown argument ${JSON.stringify(arg)}`);
    }
  }
  if (smoke) {
    if (!options.root || options.aRoot || options.bRoot) {
      return optionError(options, `--smoke needs --root <dir> and neither --a-root nor --b-root`);
    }
    if (!options.out) return optionError(options, "--smoke needs --out <file>");
    return resolvedOutput(options, "smoke");
  }
  if (!options.aRoot || !options.bRoot) return optionError(options, "compare mode needs --a-root <dir> and --b-root <dir>");
  if (!options.out) return optionError(options, "compare mode needs --out <file>");
  return resolvedOutput(options, "compare");
}

/** Resolved once here: the app writes screenshots relative to its own cwd, so the tool must read them back from the same absolute path whatever directory it was started in. */
function resolvedOutput(options: BenchOptions, mode: "compare" | "smoke"): BenchOptions {
  const out = path.resolve(options.out);
  return { ...options, mode, out, shots: path.resolve(options.shots || path.join(path.dirname(out), "shots")) };
}

export interface TemplatePlan {
  seedKey: "a" | "b";
  reason: string;
}

/**
 * One template for both trees: the base build seeds and prepares it, so the head only ever reads
 * the older schema, and no launch can see a second seeding (two seedings differ in `checked_at`,
 * which the settings row renders: desktop/web/src/views/settings.ts:92).
 */
export function templatePlan(sameBuild: boolean): TemplatePlan {
  return sameBuild
    ? { seedKey: "b", reason: "a and b are the same commit (one build): the built tree seeds the one template every launch copies" }
    : { seedKey: "a", reason: "the base tree seeds and prepares the one template every launch of both trees copies" };
}

/** Empty for the one seed a run must make; a second seeding is the difference the settings row would show. */
export function seedProblems(seeds: readonly string[]): string[] {
  if (seeds.length === 1) return [];
  return [`${seeds.length} tree(s) seeded their own template (${seeds.join(", ") || "none"}): both trees launch from copies of one template`];
}

export interface LaunchPlan {
  prepare: number;
  warmup: number;
  measured: number;
  control: number;
  shots: number;
  controlShots: number;
  total: number;
}

/** What a comparison run launches per phase, so the record's total is checkable against its parts. `attempts` multiplies the measurement protocol only: the shots are captured once, from one attempt. */
export function launchPlan(options: { samples: number; warmup: number; sameBuild: boolean; attempts?: number }): LaunchPlan {
  const attempts = options.attempts ?? 1;
  const prepare = 1;
  const warmup = options.warmup * 2 * attempts;
  const measured = options.samples * 2 * attempts;
  const control = options.sameBuild ? 0 : options.samples * 2 * attempts;
  const shots = SHOT_STATES.length * 2;
  const controlShots = options.sameBuild ? 0 : SHOT_STATES.length * 2;
  return { prepare, warmup, measured, control, shots, controlShots, total: prepare + warmup + measured + control + shots + controlShots };
}

export function smokeLaunchPlan(): LaunchPlan {
  const prepare = 1;
  const shots = SHOT_STATES.length;
  return { prepare, warmup: 0, measured: 0, control: 0, shots, controlShots: 0, total: prepare + shots };
}

export const MEASURED_KINDS = ["warmup", "sample", "control", "shot", "control-shot"] as const;

export interface LaunchShapeRow {
  label: string;
  kind: string;
  /** WebView2 reports a hidden window as `visibility: "visible"` and keeps its ticks, so the request is the only witness that a measured launch was meant to be shown. */
  hidden: boolean;
  /** The launch's frame-guard reading; null for a launch that waits on no animation frame (the prepare launch). */
  guards: GuardReading | null;
  /** Why there is no reading; empty when there is one (PREPARE_GUARDS_WHY). */
  guardsWhy: string;
}

/** The record's own arithmetic, checked before it is written: one row per launch, the plan's total, one seeded template, a shown window for every measured launch, and no guard reading without the reason why a launch waits on no animation frame. */
export function recordShapeProblems(input: {
  seeds: readonly string[];
  rows: readonly LaunchShapeRow[];
  launches: number;
  plan: LaunchPlan;
}): string[] {
  const problems = seedProblems(input.seeds);
  if (input.rows.length !== input.launches) {
    problems.push(`${input.rows.length} launch row(s) for ${input.launches} launch(es): every launch must be in the record`);
  }
  if (input.plan.total !== input.launches) {
    problems.push(`the launch plan says ${input.plan.total} launch(es), the run made ${input.launches} (${JSON.stringify(input.plan)})`);
  }
  for (const row of input.rows) {
    const measured = (MEASURED_KINDS as readonly string[]).includes(row.kind);
    if (row.hidden && measured) {
      problems.push(`${row.label}: a ${row.kind} launch requested the hidden window; every measured launch must request a shown one`);
    }
    if (!measured && row.guards !== null) {
      problems.push(`${row.label}: a ${row.kind} launch carries a guard reading; only a measured launch waits on animation frames, and a hidden window's page draws none on macOS and Linux`);
    }
    if (!measured && row.guards === null && row.guardsWhy.trim() === "") {
      problems.push(`${row.label}: a ${row.kind} launch carries no guard reading and no guardsWhy saying why`);
    }
  }
  return problems;
}

export interface Spread {
  n: number;
  min: number;
  q1: number;
  median: number;
  q3: number;
  max: number;
}

/** The p-th percentile of a sorted sample, linearly interpolated between the nearest two order statistics (type 7, the definition R and numpy default to). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  if (sorted.length === 1) return sorted[0] as number;
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  return (sorted[lower] as number) * (1 - weight) + (sorted[upper] as number) * weight;
}

export function spread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0] as number,
    q1: percentile(sorted, 0.25),
    median: percentile(sorted, 0.5),
    q3: percentile(sorted, 0.75),
    max: sorted[sorted.length - 1] as number,
  };
}

export interface Verdict {
  worse: boolean;
  /** The gap threshold read against, null when a side has no samples. */
  floor: number | null;
  /** Which term set the floor; VERDICT_RULE names the three. */
  floorSource: FloorSource | null;
  detail: string;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

export function noiseFloor(baseMedian: number, controls: readonly (Spread | null)[]): { floor: number; floorSource: FloorSource } {
  const fiveMs = MEDIAN_GAP_FLOOR_MS;
  const fivePercent = baseMedian * MEDIAN_GAP_FRACTION;
  const sides = controls.filter((side): side is Spread => side !== null);
  if (sides.length > 0) {
    const controlIqr = Math.max(...sides.map((side) => side.q3 - side.q1));
    if (controlIqr >= fiveMs && controlIqr >= fivePercent) return { floor: controlIqr, floorSource: "control IQR" };
  }
  if (fiveMs >= fivePercent) return { floor: fiveMs, floorSource: "5ms" };
  return { floor: fivePercent, floorSource: "5%" };
}

export function worseBeyondNoise(base: Spread | null, head: Spread | null, controls: readonly (Spread | null)[] = []): Verdict {
  if (!base || !head) {
    return { worse: false, floor: null, floorSource: null, detail: `one side has no samples (base ${base ? base.n : 0}, head ${head ? head.n : 0})` };
  }
  const { floor, floorSource } = noiseFloor(base.median, controls);
  const gap = head.median - base.median;
  const above = head.q1 > base.q3;
  const beyond = gap >= floor;
  return {
    worse: above && beyond,
    floor,
    floorSource,
    detail: `q1 ${round2(head.q1)} vs base q3 ${round2(base.q3)} (${above ? "above" : "not above"}); median ${round2(base.median)} -> ${
      round2(head.median)
    }, gap ${round2(gap)} (${beyond ? "beyond" : "within"})`,
  };
}

/** The floor as the record and the log state it: the rounded value and the term that set it, "floor none" without samples. */
export function floorText(verdict: Verdict): string {
  if (verdict.floor === null) return "floor none";
  return `floor ${round2(verdict.floor)} (${verdict.floorSource})`;
}

export interface MetricSamples {
  [name: string]: number[];
}

/** The four sample sets one measurement attempt reads: A's, B's and the two sides of the same-build pair. */
export interface MeasureSamples {
  a: MetricSamples;
  b: MetricSamples;
  controlA: MetricSamples;
  controlB: MetricSamples;
}

export interface MetricRowResult {
  name: string;
  a: Spread | null;
  b: Spread | null;
  controlA: Spread | null;
  controlB: Spread | null;
  verdict: Verdict;
  controlVerdict: Verdict;
}

export function metricRows(samples: MeasureSamples): MetricRowResult[] {
  const names = new Set<string>();
  for (const side of [samples.a, samples.b, samples.controlA, samples.controlB]) {
    for (const name of Object.keys(side)) names.add(name);
  }
  const order = (name: string): number => {
    const index = (METRIC_ROWS as readonly string[]).indexOf(name);
    return index < 0 ? METRIC_ROWS.length : index;
  };
  return [...names]
    .sort((left, right) => order(left) - order(right) || left.localeCompare(right))
    .map((name) => {
      const a = spread(samples.a[name] ?? []);
      const b = spread(samples.b[name] ?? []);
      const controlA = spread(samples.controlA[name] ?? []);
      const controlB = spread(samples.controlB[name] ?? []);
      return {
        name,
        a,
        b,
        controlA,
        controlB,
        verdict: worseBeyondNoise(a, b, [controlA, controlB]),
        controlVerdict: worseBeyondNoise(controlA, controlB),
      };
    });
}

/** One measurement attempt: its metric rows, why its same-build pair is not readable, and the launches whose frame sample was too short. */
export interface MeasureAttempt {
  rows: MetricRowResult[];
  /** Why this attempt's same-build pair is not readable (empty when it is). */
  unreadable: string[];
  /** The launches whose page returned fewer than MIN_FRAME_DURATIONS frame durations, one `<label>: …` line each (empty when every launch supplied a sample). */
  undersample: string[];
}

const sameBuildProblem = (name: string, verdict: Verdict): string =>
  `the same-build pair of ${name} reports a worse head (${floorText(verdict)}; ${verdict.detail}): one build measured twice moved beyond the noise, so this run's numbers are not readable`;
const controlProblem = (name: string, verdict: Verdict): string =>
  `the same-build control pair of ${name} reports a worse head (${floorText(verdict)}; ${verdict.detail}): this run's comparison is not readable`;
const beyondNoiseProblem = (name: string, verdict: Verdict): string => `metric ${name} is worse beyond noise: ${floorText(verdict)}; ${verdict.detail}`;

/** Today's failure text for rows whose same-build pair reads worse: the control pair of a two-tree run, the A/B pair itself when one build runs twice. */
export function sameBuildPairProblems(sameBuild: boolean, rows: readonly MetricRowResult[]): string[] {
  return rows.flatMap((row) => {
    if (sameBuild) return row.verdict.worse ? [sameBuildProblem(row.name, row.verdict)] : [];
    return row.controlVerdict.worse ? [controlProblem(row.name, row.controlVerdict)] : [];
  });
}

/** Every verdict failure of one attempt, in the base tool's own order: each row's A/B text before its control-pair text; empty when one build runs twice, whose reading is the same-build pair's own. */
export function metricProblems(sameBuild: boolean, rows: readonly MetricRowResult[]): string[] {
  return rows.flatMap((row) => [
    ...(row.verdict.worse ? [sameBuild ? sameBuildProblem(row.name, row.verdict) : beyondNoiseProblem(row.name, row.verdict)] : []),
    ...(!sameBuild && row.controlVerdict.worse ? [controlProblem(row.name, row.controlVerdict)] : []),
  ]);
}

export function measureAttempt(sameBuild: boolean, samples: MeasureSamples, undersample: readonly string[] = []): MeasureAttempt {
  const rows = metricRows(samples);
  return { rows, unreadable: sameBuildPairProblems(sameBuild, rows), undersample: [...undersample] };
}

/** The record's attempts block: every attempt the job made, discarded ones included, each with its rows and why it is not readable. */
export function attemptsRecord(attempts: readonly MeasureAttempt[]): Array<{ attempt: number; readable: boolean; why: string[]; metrics: MetricRowResult[] }> {
  return attempts.map((attempt, index) => ({
    attempt: index + 1,
    readable: attempt.unreadable.length === 0 && attempt.undersample.length === 0,
    why: [...attempt.unreadable, ...attempt.undersample],
    metrics: attempt.rows,
  }));
}

export type MeasureAction =
  | { action: "remeasure"; attempt: number; why: string[] }
  | { action: "verdict"; attempt: number; failures: string[] };

/** The bounded failure when the last attempt's frame sample stayed short: the attempt count, why each attempt was discarded, and every observed count, so the next step is a rerun rather than a lower MIN_FRAME_DURATIONS. */
function undersampleProblems(attempts: readonly MeasureAttempt[]): string[] {
  const detail = attempts
    .map((attempt, index) => {
      const reasons = [
        ...attempt.undersample,
        ...(attempt.unreadable.length === 0 ? [] : [`its same-build pair read worse in ${attempt.unreadable.length} row(s)`]),
      ];
      return `attempt ${index + 1}: ${reasons.join("; ")}`;
    })
    .join(" | ");
  const everyShort = attempts.every((attempt) => attempt.undersample.length > 0);
  const lead = everyShort
    ? `every one of the ${attempts.length} measurement attempt(s) returned a frame sample shorter than ${MIN_FRAME_DURATIONS} durations`
    : `measurement attempt ${attempts.length} returned a frame sample shorter than ${MIN_FRAME_DURATIONS} durations, so the run has no readable attempt`;
  const advice = everyShort
    ? "inspect the recorded counts and the runner's cadence rather than lowering the bound"
    : "re-run the job rather than lowering the bound";
  return [`${lead} (${detail}): ${advice}`];
}

/** Re-measure while the latest attempt's same-build pair or frame sample is unreadable and attempts remain; otherwise the verdict from the latest attempt, with the failures the base tool recorded and in its own order (Q-0019-02, owner decision 2026-11-26). */
export function measureAction(sameBuild: boolean, attempts: readonly MeasureAttempt[], max: number): MeasureAction {
  const last = attempts.length - 1;
  const attempt = attempts[last];
  if (attempt === undefined) throw new Error("measureAction needs at least one attempt");
  const short = attempt.undersample.length > 0;
  if ((attempt.unreadable.length === 0 && !short) || attempts.length >= max) {
    return { action: "verdict", attempt: last, failures: short ? undersampleProblems(attempts) : metricProblems(sameBuild, attempt.rows) };
  }
  return { action: "remeasure", attempt: last, why: [...attempt.unreadable, ...attempt.undersample] };
}

export function guardProblems(reading: GuardReading | null): string[] {
  if (!reading) return [`the page returned no guard reading (want {guards:{visibility,ticks,elapsedMs}}); ${GUARD_RULE}`];
  const problems: string[] = [];
  if (reading.visibility !== "visible") problems.push(`document.visibilityState = ${JSON.stringify(reading.visibility)}`);
  if (!(reading.ticks >= RAF_TICKS)) {
    problems.push(`only ${reading.ticks} requestAnimationFrame tick(s) in ${Math.round(reading.elapsedMs)} ms (want ${RAF_TICKS} within ${RAF_BUDGET_MS} ms)`);
  } else if (reading.elapsedMs > RAF_BUDGET_MS) {
    problems.push(`${RAF_TICKS} requestAnimationFrame ticks took ${Math.round(reading.elapsedMs)} ms (want at most ${RAF_BUDGET_MS} ms)`);
  }
  return problems;
}

export interface FrameSummary {
  count: number;
  median: number;
  p95: number;
  longest: number;
}

export function summariseFrames(durations: readonly number[]): FrameSummary | null {
  if (durations.length === 0) return null;
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    count: sorted.length,
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    longest: sorted[sorted.length - 1] as number,
  };
}

export interface LaunchReading {
  engine: string;
  readyAt: number;
  viewport: ViewportReading | null;
  guards: GuardReading | null;
  guardsFailed: boolean;
  metrics: Record<string, number>;
  frames: number[];
  pooled: FrameSummary | null;
  loaf: LoafReading | null;
}

/** The parse of one launch's result: the reading whenever the page's identity, window and metrics graded, every problem, and the one shortfall a re-measure can repair. */
export interface LaunchParse {
  /** Null only when a problem leaves even the launch's identity, window or metrics unusable; a frame sample that is merely short still returns its reading, with the shortfall in framesShort. */
  reading: LaunchReading | null;
  problems: string[];
  /**
   * The frame sample's observed size when that shortfall is the only problem: the page reported its
   * window and metrics, but fewer than MIN_FRAME_DURATIONS durations (0 included: no duration was
   * recorded). The caller re-measures inside the measure bound instead of failing the launch; null
   * when any other problem is present, which no re-measure repairs.
   */
  framesShort: number | null;
}

export function readLaunch(value: unknown): LaunchParse {
  const problems: string[] = [];
  const engine = stringField(field(value, "engine"), "userAgent");
  if (!engine) problems.push("the page returned no navigator.userAgent");
  const readyAt = numberField(value, "readyAt");
  if (readyAt === undefined || !Number.isFinite(readyAt)) problems.push("the page returned no readyAt timestamp");
  const viewport = readViewport(value);
  if (!viewport) problems.push("the page returned no viewport reading (want {viewport:{width,height,dpr}})");
  const guards = readGuards(value);
  const failed = guardProblems(guards);
  if (problems.length > 0) return { reading: null, problems, framesShort: null };
  if (failed.length > 0) {
    return {
      reading: {
        engine: engine as string,
        readyAt: readyAt as number,
        viewport,
        guards,
        guardsFailed: true,
        metrics: {},
        frames: [],
        pooled: null,
        loaf: readLoaf(field(value, "loaf")),
      },
      problems: [],
      framesShort: null,
    };
  }
  const metrics: Record<string, number> = {};
  for (const name of PAGE_METRICS) {
    const seconds = numberField(field(value, "metrics"), name);
    if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) problems.push(`the page returned no ${name}`);
    else metrics[name] = seconds;
  }
  const durations = field(value, "durations");
  const frames: number[] = [];
  let short: number | null = null;
  if (!Array.isArray(durations)) {
    problems.push(`the page returned no frame duration(s), want at least ${MIN_FRAME_DURATIONS}`);
  } else {
    let malformed = false;
    for (const duration of durations) {
      if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) {
        problems.push("a frame duration is not a finite, non-negative number");
        malformed = true;
        break;
      }
      frames.push(duration);
    }
    if (!malformed && durations.length < MIN_FRAME_DURATIONS) {
      short = durations.length;
      problems.push(`the page returned ${durations.length} frame duration(s), want at least ${MIN_FRAME_DURATIONS}`);
    }
  }
  if (problems.length > 1 || (problems.length === 1 && short === null)) return { reading: null, problems, framesShort: null };
  return {
    reading: {
      engine: engine as string,
      readyAt: readyAt as number,
      viewport,
      guards,
      guardsFailed: false,
      metrics,
      frames,
      pooled: summariseFrames(frames),
      loaf: readLoaf(field(value, "loaf")),
    },
    problems,
    framesShort: short,
  };
}

export function readShotLaunch(value: unknown): { reading: ShotLaunchReading | null; problems: string[] } {
  const problems: string[] = [];
  const engine = stringField(field(value, "engine"), "userAgent");
  if (!engine) problems.push("the page returned no navigator.userAgent");
  const readyAt = numberField(value, "readyAt");
  if (readyAt === undefined || !Number.isFinite(readyAt)) problems.push("the page returned no readyAt timestamp");
  const viewport = readViewport(value);
  if (!viewport) problems.push("the page returned no viewport reading (want {viewport:{width,height,dpr}})");
  const guards = readGuards(value);
  const failed = guardProblems(guards);
  const shots = stringField(value, "shots");
  if (failed.length === 0 && shots === undefined) problems.push("the page returned no shots field");
  const titlebar = readTitlebar(value);
  if (failed.length === 0 && titlebar.reading === null) problems.push(...titlebar.problems);
  if (problems.length > 0) return { reading: null, problems };
  return {
    reading: {
      engine: engine as string,
      readyAt: readyAt as number,
      viewport,
      guards,
      guardsFailed: failed.length > 0,
      shots: shots ?? "",
      file: stringField(value, "file") ?? null,
      error: stringField(value, "error") ?? null,
      loaf: readLoaf(field(value, "loaf")),
      titlebar: titlebar.reading,
    },
    problems: [],
  };
}

