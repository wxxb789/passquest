import path from "node:path";

import {
  attemptsRecord,
  CONTENT_HEIGHT,
  CONTENT_WIDTH,
  DEFAULT_SAMPLES,
  DEFAULT_WARMUP,
  floorText,
  guardProblems,
  MAX_MEASURE_ATTEMPTS,
  measureAction,
  measureAttempt,
  MEDIAN_GAP_FLOOR_MS,
  MEDIAN_GAP_FRACTION,
  metricRows,
  MIN_FRAME_DURATIONS,
  PAGE_METRICS,
  parseBenchArgs,
  RAF_BUDGET_MS,
  readLaunch,
  spread,
  worseBeyondNoise,
} from "./bench.ts";
import type { BenchOptions, MeasureSamples } from "./bench.ts";
import { shotSelfCheckCases } from "./bench-self-check-shots.ts";

export interface SelfCheckCase {
  name: string;
  /** Null when the function under test behaved as required; otherwise what it did instead. */
  check: () => string | null;
}

const expect = (ok: boolean, message: string): string | null => (ok ? null : message);

export function selfCheckCases(): SelfCheckCase[] {
  const options = (argv: string[]): BenchOptions => parseBenchArgs(argv);
  const gradedMetrics = (): Record<string, number> => {
    const metrics: Record<string, number> = {};
    for (const name of PAGE_METRICS) metrics[name] = 100;
    return metrics;
  };
  const auditedViewport = { width: CONTENT_WIDTH, height: CONTENT_HEIGHT, dpr: 1 };
  const attemptSamples = (a: number[], b: number[], controlA: number[], controlB: number[]): MeasureSamples => ({
    a: { m: a },
    b: { m: b },
    controlA: { m: controlA },
    controlB: { m: controlB },
  });
  const flat = (value: number): number[] => Array.from({ length: 9 }, () => value);
  const timingLaunch = (frames: number): Record<string, unknown> => ({
    engine: { userAgent: "ua" },
    readyAt: 1,
    viewport: auditedViewport,
    guards: { visibility: "visible", ticks: 30, elapsedMs: 500 },
    metrics: gradedMetrics(),
    durations: Array.from({ length: frames }, () => 16.7),
  });
  return [
    {
      name: "args: compare defaults",
      check: () => {
        const parsed = options(["--a-root", "a", "--b-root", ".", "--out", "run/record.json"]);
        const explicit = options(["--a-root", "a", "--b-root", ".", "--out", "run/record.json", "--shots", "pics", "--branch", "goal/0022-p3"]);
        return expect(
          parsed.mode === "compare" &&
            parsed.aRoot === "a" &&
            parsed.bRoot === "." &&
            parsed.samples === DEFAULT_SAMPLES &&
            parsed.warmup === DEFAULT_WARMUP &&
            parsed.out === path.resolve("run", "record.json") &&
            parsed.shots === path.resolve("run", "shots") &&
            parsed.branch === "" &&
            explicit.shots === path.resolve("pics") &&
            explicit.branch === "goal/0022-p3",
          `parsed ${JSON.stringify(parsed)}, explicit ${JSON.stringify(explicit)}`,
        );
      },
    },
    {
      name: "args must fail: one tree without the other",
      check: () => {
        const parsed = options(["--a-root", "a", "--out", "record.json"]);
        return expect(parsed.mode === "error" && parsed.error.includes("--b-root"), `parsed ${JSON.stringify(parsed)}`);
      },
    },
    {
      name: "args must fail: --branch without a value",
      check: () => {
        const parsed = options(["--a-root", "a", "--b-root", ".", "--out", "r.json", "--branch"]);
        return expect(parsed.mode === "error" && parsed.error.includes("--branch"), `parsed ${JSON.stringify(parsed)}`);
      },
    },
    {
      name: "args must fail: --samples 0",
      check: () => {
        const parsed = options(["--a-root", "a", "--b-root", ".", "--out", "r.json", "--samples", "0"]);
        return expect(parsed.mode === "error" && parsed.error.includes("--samples"), `parsed ${JSON.stringify(parsed)}`);
      },
    },
    {
      name: "args: render smoke",
      check: () => {
        const parsed = options(["--root", ".", "--smoke", "--out", "smoke.json"]);
        return expect(
          parsed.mode === "smoke" && parsed.root === "." && parsed.out === path.resolve("smoke.json") && parsed.shots === path.resolve("shots"),
          `parsed ${JSON.stringify(parsed)}`,
        );
      },
    },
    {
      name: "args must fail: a smoke mixed with two trees",
      check: () => {
        const parsed = options(["--root", ".", "--smoke", "--a-root", "a", "--b-root", ".", "--out", "s.json"]);
        return expect(parsed.mode === "error", `parsed ${JSON.stringify(parsed)}`);
      },
    },
    {
      name: "args must fail: an unknown argument",
      check: () => {
        const parsed = options(["--depth", "2"]);
        return expect(parsed.mode === "error" && parsed.error.includes("--depth"), `parsed ${JSON.stringify(parsed)}`);
      },
    },
    {
      name: "spread: quartiles of an odd sample",
      check: () => {
        const got = spread([5, 1, 3]);
        return expect(got?.n === 3 && got.min === 1 && got.q1 === 2 && got.median === 3 && got.q3 === 4 && got.max === 5, `spread = ${JSON.stringify(got)}`);
      },
    },
    {
      name: "spread must fail: an empty sample is no spread",
      check: () => expect(spread([]) === null, `spread([]) = ${JSON.stringify(spread([]))}`),
    },
    {
      name: "verdict must fail: a shifted build is worse",
      check: () => {
        const base = spread(Array.from({ length: 9 }, (_, i) => 100 + i));
        const head = spread(Array.from({ length: 9 }, (_, i) => 140 + i));
        const verdict = worseBeyondNoise(base, head);
        return expect(verdict.worse, `verdict = ${JSON.stringify(verdict)}`);
      },
    },
    {
      name: "verdict: an identical sample is not worse",
      check: () => {
        const sample = [10, 11, 12, 13, 14, 15, 16, 17, 18];
        const verdict = worseBeyondNoise(spread(sample), spread(sample));
        return expect(!verdict.worse, `verdict = ${JSON.stringify(verdict)}`);
      },
    },
    {
      name: "verdict: a gap inside the floor is not worse",
      check: () => {
        const base = spread(Array.from({ length: 9 }, () => 100));
        const head = spread(Array.from({ length: 9 }, () => 101));
        const verdict = worseBeyondNoise(base, head);
        return expect(!verdict.worse, `verdict = ${JSON.stringify(verdict)}`);
      },
    },
    {
      name: "verdict: quartiles that overlap are not worse",
      check: () => {
        const base = spread([100, 110, 120, 130, 140, 150, 160, 170, 180]);
        const head = spread([110, 120, 130, 140, 150, 160, 170, 180, 190]);
        const verdict = worseBeyondNoise(base, head);
        return expect(!verdict.worse, `verdict = ${JSON.stringify(verdict)}`);
      },
    },
    {
      name: "verdict must fail: a 5% gap with Q1 above Q3 alone is worse",
      check: () => {
        const base = spread(Array.from({ length: 9 }, (_, i) => 1000 + i));
        const head = spread(Array.from({ length: 9 }, (_, i) => 1100 + i));
        const verdict = worseBeyondNoise(base, head);
        return expect(verdict.worse && verdict.detail.includes("beyond"), `verdict = ${JSON.stringify(verdict)}`);
      },
    },
    {
      name: "verdict: the control IQR sets the floor and turns a WORSE into ok",
      check: () => {
        const base = spread([10, 20, 30, 40, 50]);
        const head = spread([60, 70, 80, 90, 100]);
        const controls = [spread([0, 10, 20, 30, 40]), spread([0, 10, 90, 100, 110])];
        const fixed = worseBeyondNoise(base, head);
        const measured = worseBeyondNoise(base, head, controls);
        return expect(
          fixed.worse && fixed.floor === 5 && fixed.floorSource === "5ms" && !measured.worse && measured.floor === 90 && measured.floorSource === "control IQR",
          `fixed ${JSON.stringify(fixed)}, measured ${JSON.stringify(measured)}`,
        );
      },
    },
    {
      name: "verdict must fail: a gap beyond the control IQR is still worse",
      check: () => {
        const base = spread([10, 20, 30, 40, 50]);
        const head = spread([110, 120, 130, 140, 150]);
        const controls = [spread([0, 10, 20, 30, 40]), spread([0, 10, 90, 100, 110])];
        const verdict = worseBeyondNoise(base, head, controls);
        return expect(verdict.worse && verdict.floor === 90 && verdict.floorSource === "control IQR", `verdict = ${JSON.stringify(verdict)}`);
      },
    },
    {
      name: "verdict: a metric without control samples keeps max(5 ms, 5%)",
      check: () => {
        const bytes = spread([186489]);
        const large = worseBeyondNoise(bytes, bytes, [null, null]);
        const short = worseBeyondNoise(spread([40, 50, 60]), spread([40, 50, 60]));
        return expect(
          large.floor === 186489 * MEDIAN_GAP_FRACTION &&
            large.floorSource === "5%" &&
            short.floor === MEDIAN_GAP_FLOOR_MS &&
            short.floorSource === "5ms",
          `large ${JSON.stringify(large)}, short ${JSON.stringify(short)}`,
        );
      },
    },
    {
      name: "verdict: the record and log floor text names the rounded floor and the term that set it",
      check: () => {
        const measured = worseBeyondNoise(spread([10, 20, 30, 40, 50]), spread([60, 70, 80, 90, 100]), [spread([0, 10, 90, 100, 110])]);
        const none = worseBeyondNoise(null, spread([1]));
        return expect(
          floorText(measured) === "floor 90 (control IQR)" && floorText(none) === "floor none",
          `measured ${floorText(measured)}, none ${floorText(none)}`,
        );
      },
    },
    {
      name: "metric rows: the A/B verdict reads the control pair, the control pair's own verdict keeps the fixed floor",
      check: () => {
        const rows = metricRows({
          a: { m: [10, 20, 30, 40, 50] },
          b: { m: [60, 70, 80, 90, 100] },
          controlA: { m: [0, 10, 20, 30, 40] },
          controlB: { m: [0, 10, 90, 100, 110] },
        });
        const row = rows[0];
        return expect(
          rows.length === 1 &&
            row !== undefined &&
            !row.verdict.worse &&
            row.verdict.floor === 90 &&
            row.verdict.floorSource === "control IQR" &&
            row.controlVerdict.floor === 5 &&
            row.controlVerdict.floorSource === "5ms",
          `rows = ${JSON.stringify(rows)}`,
        );
      },
    },
    {
      name: "measure: an unreadable pair then a readable attempt passes on attempt 2",
      check: () => {
        const first = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(140)));
        const second = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)));
        const one = measureAction(false, [first], MAX_MEASURE_ATTEMPTS);
        const two = measureAction(false, [first, second], MAX_MEASURE_ATTEMPTS);
        return expect(
          first.unreadable.length === 1 &&
            first.unreadable[0]?.includes("control pair of m") === true &&
            one.action === "remeasure" &&
            two.action === "verdict" &&
            two.attempt === 1 &&
            two.failures.length === 0,
          `first ${JSON.stringify(first.unreadable)}, one ${JSON.stringify(one)}, two ${JSON.stringify(two)}`,
        );
      },
    },
    {
      name: "measure must fail: an unreadable pair then a readable attempt whose A/B verdict is worse",
      check: () => {
        const first = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(140)));
        const second = measureAttempt(false, attemptSamples(flat(100), flat(140), flat(100), flat(100)));
        const two = measureAction(false, [first, second], MAX_MEASURE_ATTEMPTS);
        return expect(
          two.action === "verdict" && two.attempt === 1 && two.failures.length === 1 && (two.failures[0] ?? "").includes("metric m is worse beyond noise"),
          `two ${JSON.stringify(two)}`,
        );
      },
    },
    {
      name: "measure must fail: every attempt's pair unreadable keeps today's not-readable failure",
      check: () => {
        const unreadable = () => measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(140)));
        const two = measureAction(false, [unreadable(), unreadable()], MAX_MEASURE_ATTEMPTS);
        const three = measureAction(false, [unreadable(), unreadable(), unreadable()], MAX_MEASURE_ATTEMPTS);
        return expect(
          two.action === "remeasure" &&
            three.action === "verdict" &&
            three.attempt === 2 &&
            three.failures.length === 1 &&
            (three.failures[0] ?? "").includes("the same-build control pair of m reports a worse head") &&
            (three.failures[0] ?? "").includes("this run's comparison is not readable"),
          `two ${JSON.stringify(two)}, three ${JSON.stringify(three)}`,
        );
      },
    },
    {
      name: "measure must fail: the attempt bound stops the re-measures",
      check: () => {
        const unreadable = () => measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(140)));
        const bounded = measureAction(false, [unreadable(), unreadable()], MAX_MEASURE_ATTEMPTS - 1);
        return expect(bounded.action === "verdict" && bounded.attempt === 1 && bounded.failures.length === 1, `bounded ${JSON.stringify(bounded)}`);
      },
    },
    {
      name: "measure must fail: a readable worse first attempt is never re-measured away",
      check: () => {
        const worse = measureAttempt(false, attemptSamples(flat(100), flat(140), flat(100), flat(100)));
        const action = measureAction(false, [worse], MAX_MEASURE_ATTEMPTS);
        return expect(
          action.action === "verdict" && action.attempt === 0 && action.failures.length === 1 && (action.failures[0] ?? "").includes("metric m is worse beyond noise"),
          `action ${JSON.stringify(action)}`,
        );
      },
    },
    {
      name: "measure: a same-commit run's own pair re-measures and keeps its own failure text",
      check: () => {
        const unreadable = () => measureAttempt(true, attemptSamples(flat(100), flat(140), [], []));
        const ok = measureAttempt(true, attemptSamples(flat(100), flat(100), [], []));
        const one = measureAction(true, [unreadable()], MAX_MEASURE_ATTEMPTS);
        const two = measureAction(true, [unreadable(), ok], MAX_MEASURE_ATTEMPTS);
        const none = measureAction(true, [unreadable(), unreadable(), unreadable()], MAX_MEASURE_ATTEMPTS);
        return expect(
          one.action === "remeasure" &&
            two.action === "verdict" &&
            two.attempt === 1 &&
            two.failures.length === 0 &&
            none.action === "verdict" &&
            none.failures.length === 1 &&
            (none.failures[0] ?? "").includes("the same-build pair of m reports a worse head") &&
            (none.failures[0] ?? "").includes("this run's numbers are not readable"),
          `one ${JSON.stringify(one)}, two ${JSON.stringify(two)}, none ${JSON.stringify(none)}`,
        );
      },
    },
    {
      name: "measure: the record's attempts block keeps every attempt, discarded ones included",
      check: () => {
        const unreadable = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(140)));
        const ok = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)));
        const rows = attemptsRecord([unreadable, ok]);
        return expect(
          rows.length === 2 &&
            rows[0]?.attempt === 1 &&
            rows[0]?.readable === false &&
            rows[0]?.why.length === 1 &&
            rows[0].metrics.length === 1 &&
            rows[1]?.attempt === 2 &&
            rows[1]?.readable === true &&
            rows[1]?.why.length === 0,
          `rows = ${JSON.stringify(rows)}`,
        );
      },
    },
    {
      name: "measure must fail: the exhausted attempt's failures keep the base tool's order, each row's A/B text before its control pair",
      check: () => {
        const attempt = measureAttempt(false, attemptSamples(flat(100), flat(140), flat(100), flat(140)));
        const action = measureAction(false, [attempt], 1);
        return expect(
          action.action === "verdict" &&
            action.attempt === 0 &&
            action.failures.length === 2 &&
            (action.failures[0] ?? "").includes("metric m is worse beyond noise") &&
            (action.failures[1] ?? "").includes("the same-build control pair of m reports a worse head"),
          `action ${JSON.stringify(action)}`,
        );
      },
    },
    {
      name: "measure: a short frame sample re-measures inside the bound and passes on a later attempt",
      check: () => {
        const parsed = readLaunch(timingLaunch(MIN_FRAME_DURATIONS - 1));
        const short = `warmup-a-0: ${parsed.problems.join("; ")}`;
        const first = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)), [short]);
        const second = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)));
        const one = measureAction(false, [first], MAX_MEASURE_ATTEMPTS);
        const two = measureAction(false, [first, second], MAX_MEASURE_ATTEMPTS);
        return expect(
          parsed.framesShort === MIN_FRAME_DURATIONS - 1 &&
            first.unreadable.length === 0 &&
            first.undersample.length === 1 &&
            one.action === "remeasure" &&
            one.why.some((line) => line.includes(`${MIN_FRAME_DURATIONS - 1} frame duration(s)`)) &&
            two.action === "verdict" &&
            two.attempt === 1 &&
            two.failures.length === 0,
          `one ${JSON.stringify(one)}, two ${JSON.stringify(two)}`,
        );
      },
    },
    {
      name: "measure must fail: a frame sample short in every bounded attempt names each attempt's count",
      check: () => {
        const short = (index: number) =>
          `warmup-a-0${index === 0 ? "" : `-r${index + 1}`}: the page returned ${MIN_FRAME_DURATIONS - 1} frame duration(s), want at least ${MIN_FRAME_DURATIONS}`;
        const attempt = (index: number) => measureAttempt(false, attemptSamples(flat(100), flat(140), flat(100), flat(100)), [short(index)]);
        const two = measureAction(false, [attempt(0), attempt(1)], MAX_MEASURE_ATTEMPTS);
        const three = measureAction(false, [attempt(0), attempt(1), attempt(2)], MAX_MEASURE_ATTEMPTS);
        const failure = three.action === "verdict" ? (three.failures[0] ?? "") : "";
        return expect(
          two.action === "remeasure" &&
            three.action === "verdict" &&
            three.attempt === 2 &&
            three.failures.length === 1 &&
            failure.includes("every one of the 3 measurement attempt(s)") &&
            failure.includes("attempt 1:") &&
            failure.includes("attempt 2:") &&
            failure.includes("attempt 3:") &&
            failure.includes(`${MIN_FRAME_DURATIONS - 1} frame duration(s)`) &&
            !failure.includes("worse beyond noise") &&
            !failure.includes("reports a worse head"),
          `two ${JSON.stringify(two)}, three ${JSON.stringify(three)}`,
        );
      },
    },
    {
      name: "measure must fail: a short last attempt beside worse earlier ones names the real mix",
      check: () => {
        const unreadable = () => measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(140)));
        const short = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)), [
          `warmup-a-0-r3: the page returned ${MIN_FRAME_DURATIONS - 1} frame duration(s), want at least ${MIN_FRAME_DURATIONS}`,
        ]);
        const action = measureAction(false, [unreadable(), unreadable(), short], MAX_MEASURE_ATTEMPTS);
        const failure = action.action === "verdict" ? (action.failures[0] ?? "") : "";
        return expect(
          action.action === "verdict" &&
            action.attempt === 2 &&
            action.failures.length === 1 &&
            failure.includes(`measurement attempt 3 returned a frame sample shorter than ${MIN_FRAME_DURATIONS} durations`) &&
            !failure.includes("every one of") &&
            failure.includes("attempt 1:") &&
            failure.includes("attempt 2:") &&
            failure.includes("same-build pair read worse") &&
            failure.includes(`${MIN_FRAME_DURATIONS - 1} frame duration(s)`),
          `action ${JSON.stringify(action)}`,
        );
      },
    },
    {
      name: "measure must fail: an earlier short attempt never hides the final attempt's worse pair",
      check: () => {
        const short = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)), [
          `sample-a-0: the page returned ${MIN_FRAME_DURATIONS - 1} frame duration(s), want at least ${MIN_FRAME_DURATIONS}`,
        ]);
        const worse = () => measureAttempt(false, attemptSamples(flat(100), flat(140), flat(100), flat(140)));
        const action = measureAction(false, [short, worse(), worse()], MAX_MEASURE_ATTEMPTS);
        return expect(
          action.action === "verdict" &&
            action.attempt === 2 &&
            action.failures.some((line) => line.includes("metric m is worse beyond noise")) &&
            !action.failures.some((line) => line.includes("frame sample shorter")),
          `action ${JSON.stringify(action)}`,
        );
      },
    },
    {
      name: "measure must fail: a short frame sample and a worse pair in one attempt keep both reasons",
      check: () => {
        const both = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(140)), [
          `sample-a-3: the page returned ${MIN_FRAME_DURATIONS - 1} frame duration(s), want at least ${MIN_FRAME_DURATIONS}`,
        ]);
        const one = measureAction(false, [both], MAX_MEASURE_ATTEMPTS);
        const bounded = measureAction(false, [both, both, both], MAX_MEASURE_ATTEMPTS);
        return expect(
          one.action === "remeasure" &&
            one.why.length === 2 &&
            one.why.some((line) => line.includes(`${MIN_FRAME_DURATIONS - 1} frame duration(s)`)) &&
            one.why.some((line) => line.includes("same-build control pair of m reports a worse head")) &&
            bounded.action === "verdict" &&
            bounded.failures.length === 1 &&
            (bounded.failures[0] ?? "").includes(`${MIN_FRAME_DURATIONS - 1} frame duration(s)`) &&
            (bounded.failures[0] ?? "").includes("its same-build pair read worse in 1 row(s)"),
          `one ${JSON.stringify(one)}, bounded ${JSON.stringify(bounded)}`,
        );
      },
    },
    {
      name: "measure: the attempts block records a short frame sample as unreadable with its count",
      check: () => {
        const short = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)), [
          `warmup-a-0: the page returned ${MIN_FRAME_DURATIONS - 1} frame duration(s), want at least ${MIN_FRAME_DURATIONS}`,
        ]);
        const ok = measureAttempt(false, attemptSamples(flat(100), flat(100), flat(100), flat(100)));
        const rows = attemptsRecord([short, ok]);
        return expect(
          rows.length === 2 &&
            rows[0]?.readable === false &&
            rows[0]?.why.length === 1 &&
            (rows[0].why[0] ?? "").includes(`${MIN_FRAME_DURATIONS - 1} frame duration(s)`) &&
            rows[1]?.readable === true &&
            rows[1]?.why.length === 0,
          `rows ${JSON.stringify(rows)}`,
        );
      },
    },
    {
      name: "guards must fail: a hidden page",
      check: () => {
        const problems = guardProblems({ visibility: "hidden", ticks: 30, elapsedMs: 500 });
        return expect(problems.length === 1 && problems[0]?.includes("visibilityState"), `problems = ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "guards must fail: a throttled page",
      check: () => {
        const problems = guardProblems({ visibility: "visible", ticks: 1, elapsedMs: 750 });
        return expect(problems.length === 1 && (problems[0] ?? "").includes("requestAnimationFrame"), `problems = ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "guards must fail: no guard reading",
      check: () => expect(guardProblems(null).length === 1, `problems = ${JSON.stringify(guardProblems(null))}`),
    },
    {
      name: "guards: a visible page at 30 ticks passes",
      check: () => expect(guardProblems({ visibility: "visible", ticks: 30, elapsedMs: 502 }).length === 0, `problems = ${JSON.stringify(guardProblems({ visibility: "visible", ticks: 30, elapsedMs: 502 }))}`),
    },
    {
      name: "guards must fail: 30 ticks that took longer than the budget",
      check: () => {
        const problems = guardProblems({ visibility: "visible", ticks: 31, elapsedMs: RAF_BUDGET_MS + 500 });
        return expect(problems.length === 1 && (problems[0] ?? "").includes("at most"), `problems = ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "launch: a guard-failed launch parses without samples",
      check: () => {
        const { reading, problems } = readLaunch({ engine: { userAgent: "ua" }, readyAt: 1, viewport: auditedViewport, guards: { visibility: "hidden", ticks: 0, elapsedMs: 750 } });
        return expect(problems.length === 0 && reading?.guardsFailed === true && reading.metrics.readyMs === undefined, `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "launch must fail: a graded launch without a viewport",
      check: () => {
        const { reading, problems } = readLaunch({ engine: { userAgent: "ua" }, readyAt: 1, guards: { visibility: "visible", ticks: 30, elapsedMs: 500 } });
        return expect(reading === null && problems.some((problem) => problem.includes("viewport")), `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "launch must fail: a graded launch without one metric",
      check: () => {
        const metrics = gradedMetrics();
        delete metrics["coachReplyMs"];
        const { reading, problems } = readLaunch({
          engine: { userAgent: "ua" },
          readyAt: 1,
          viewport: auditedViewport,
          guards: { visibility: "visible", ticks: 30, elapsedMs: 500 },
          metrics,
          durations: Array.from({ length: MIN_FRAME_DURATIONS }, () => 16.7),
        });
        return expect(reading === null && problems.some((problem) => problem.includes("coachReplyMs")), `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "launch: an empty frame sample is a shortfall a re-measure can repair",
      check: () => {
        const { reading, problems, framesShort } = readLaunch({
          engine: { userAgent: "ua" },
          readyAt: 1,
          viewport: auditedViewport,
          guards: { visibility: "visible", ticks: 30, elapsedMs: 500 },
          metrics: gradedMetrics(),
          durations: [],
        });
        return expect(
          reading !== null && reading.pooled === null && framesShort === 0 && problems.some((problem) => problem.includes("frame duration")),
          `reading ${JSON.stringify(reading)}, framesShort ${framesShort}, problems ${JSON.stringify(problems)}`,
        );
      },
    },
    {
      name: "launch: a 19-of-20 frame sample is a shortfall a re-measure can repair",
      check: () => {
        const short = readLaunch(timingLaunch(MIN_FRAME_DURATIONS - 1));
        const complete = readLaunch(timingLaunch(MIN_FRAME_DURATIONS));
        return expect(
          short.reading !== null &&
            short.reading.pooled?.count === MIN_FRAME_DURATIONS - 1 &&
            short.framesShort === MIN_FRAME_DURATIONS - 1 &&
            short.problems.length === 1 &&
            (short.problems[0] ?? "").includes(`${MIN_FRAME_DURATIONS - 1} frame duration(s)`) &&
            complete.reading !== null &&
            complete.framesShort === null,
          `short framesShort ${short.framesShort}, problems ${JSON.stringify(short.problems)}, complete framesShort ${complete.framesShort}, problems ${JSON.stringify(complete.problems)}`,
        );
      },
    },
    {
      name: "launch must fail: a short frame sample beside a missing metric is not re-measurable",
      check: () => {
        const metrics = gradedMetrics();
        delete metrics["coachReplyMs"];
        const { reading, problems, framesShort } = readLaunch({ ...timingLaunch(MIN_FRAME_DURATIONS - 1), metrics });
        return expect(reading === null && framesShort === null && problems.length === 2, `framesShort ${framesShort}, problems ${JSON.stringify(problems)}`);
      },
    },
    {
      name: "launch must fail: a short frame sample with a malformed duration is not re-measurable",
      check: () => {
        const durations = Array.from({ length: MIN_FRAME_DURATIONS - 1 }, () => 16.7);
        durations[3] = -1;
        const { reading, problems, framesShort } = readLaunch({ ...timingLaunch(MIN_FRAME_DURATIONS - 1), durations });
        return expect(
          reading === null && framesShort === null && problems.length === 1 && (problems[0] ?? "").includes("not a finite, non-negative number"),
          `framesShort ${framesShort}, problems ${JSON.stringify(problems)}`,
        );
      },
    },
    {
      name: "launch must fail: a frame sample that is not an array is not re-measurable",
      check: () => {
        const { reading, problems, framesShort } = readLaunch({ ...timingLaunch(0), durations: "19" });
        return expect(
          reading === null && framesShort === null && problems.some((problem) => problem.includes("no frame duration(s)")),
          `framesShort ${framesShort}, problems ${JSON.stringify(problems)}`,
        );
      },
    },
    {
      name: "launch: a graded launch parses into a sample",
      check: () => {
        const { reading, problems } = readLaunch({
          engine: { userAgent: "ua" },
          readyAt: 1,
          viewport: { width: CONTENT_WIDTH, height: CONTENT_HEIGHT, dpr: 1.25 },
          guards: { visibility: "visible", ticks: 30, elapsedMs: 500 },
          metrics: gradedMetrics(),
          durations: [16, 17, 16, 18, 16, 33, 16, 17, 16, 17, 16, 17, 16, 17, 16, 17, 16, 17, 16, 17],
          loaf: { supported: false, entries: 0, totalMs: 0, maxMs: 0 },
        });
        return expect(
          problems.length === 0 &&
            reading?.metrics["answerSelectMs"] === 100 &&
            reading.pooled?.count === 20 &&
            reading.pooled.longest === 33 &&
            reading.viewport?.dpr === 1.25 &&
            reading.loaf?.supported === false,
          `reading ${JSON.stringify(reading)}, problems ${JSON.stringify(problems)}`,
        );
      },
    },
    ...shotSelfCheckCases(),
  ];
}
