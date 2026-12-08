#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import path from "node:path";

import {
  attemptsRecord,
  BUNDLE_METRICS,
  CONTENT_SIZE,
  compareShots,
  floorText,
  GUARD_RULE,
  launchPlan,
  MAX_MEASURE_ATTEMPTS,
  MIN_FRAME_DURATIONS,
  measureAction,
  measureAttempt,
  parseBenchArgs,
  PREPARE_GUARDS_WHY,
  readVisualAllowlist,
  SHOT_STATES,
  shotScript,
  shotStateOf,
  summariseFrames,
  templatePlan,
  timingScript,
  USAGE,
  VERDICT_RULE,
  VISUAL_ALLOWLIST,
  visualFindings,
} from "../lib/bench.ts";
import { selfCheckCases } from "../lib/bench-self-check.ts";
import type {
  BenchOptions,
  MeasureAttempt,
  MetricSamples,
  ShotRecord,
  ShotRow,
} from "../lib/bench.ts";
import { runMain } from "../lib/process.ts";
import { resolve } from "../lib/repo.ts";
import {
  addSample,
  buildTree,
  cadenceLine,
  checkRunShape,
  closeRun,
  commitOf,
  engineLine,
  fail,
  freshData,
  graded,
  gradedShot,
  guardsSummary,
  hasShotHook,
  launch,
  newRun,
  note,
  prepareTree,
  readShot,
  runnerInfo,
  say,
  seedTree,
  SHOT_SCOPE,
  spreadLine,
  staleShotsDirectory,
  writeRecord,
} from "./frontend-bench-runtime.ts";
import { runSmoke } from "./frontend-bench-smoke.ts";

const OWN_TREE = path.resolve(import.meta.dir, "..", "..");
/** Where every interaction metric ends (the page scripts' mutation-driven waiter): the mutation that made the condition true, not the shared poll's next tick. */
const INTERACTION_END = "ending at the mutation that made it true, not on a poll tick";
/** What each metric row measures; the record carries this so a number is never read without it. */
const METRIC_NOTES: Record<string, string> = {
  readyMs: "the tool's launch call to the page observing window.__pq.ready (a 50 ms poll: its granularity is part of every readyMs sample)",
  answerSelectMs: `the option keypress to .opt[aria-checked=true], ${INTERACTION_END}`,
  submitFeedbackMs: `the Enter keypress on a chosen option to [data-testid=feedback], ${INTERACTION_END}`,
  coachReplyMs: `the coach send click to [data-testid=coach-reply] or [data-testid=coach-failure], ${INTERACTION_END}`,
  "roomSwitch.report": `location.hash = #/report to [data-testid=report] with no loading card, ${INTERACTION_END}`,
  "roomSwitch.anki": `location.hash = #/anki to [data-testid=note] with no loading card, ${INTERACTION_END}`,
  "roomSwitch.settings": `location.hash = #/settings to a provider row with no loading card, ${INTERACTION_END}`,
  "roomSwitch.assess": `location.hash = #/assess to [data-act=run-ask] with no loading card, ${INTERACTION_END}`,
  "frames.median": "per launch: the median frame duration of the sheet-open + scroll sample",
  "frames.p95": "per launch: the 95th percentile of that sample",
  "frames.longest": "per launch: the longest frame of that sample",
  "bundle.mainJs": "bytes of internal/desktop/web/dist/main.js in that tree's own build",
  "bundle.mainCss": "bytes of internal/desktop/web/dist/main.css in that tree's own build",
  "loaf.entries": "per launch: long-animation-frame entries the page observed (a Chromium-only enrichment: WebView2 reports them, WKWebView and WebKitGTK have no such entry type, and every launch row of such an engine carries loaf: null)",
  "loaf.totalMs": "per launch: the sum of those entries' durations",
  "loaf.maxMs": "per launch: the longest of those entries",
};

async function runCompare(options: BenchOptions): Promise<number> {
  const run = newRun(options);
  const started = new Date();
  const engines: Record<string, string> = {};
  const attempts: MeasureAttempt[] = [];
  let verdictAttempt = 0;
  let verdictShort = false;
  let verdictPooled: Record<"a" | "b" | "controlA" | "controlB", number[]> = { a: [], b: [], controlA: [], controlB: [] };
  let verdictFailures: string[] = [];
  const shots: Record<"a" | "b" | "controlA" | "controlB", Record<string, ShotRecord>> = { a: {}, b: {}, controlA: {}, controlB: {} };
  const shotTally: Record<"a" | "b", { captured: number; unbound: number; failed: number }> = {
    a: { captured: 0, unbound: 0, failed: 0 },
    b: { captured: 0, unbound: 0, failed: 0 },
  };
  const record: Record<string, unknown> = {
    tool: "frontend-bench",
    version: 1,
    mode: "compare",
    label: options.label,
    startedAt: started.toISOString(),
    platform: { os: process.platform, arch: process.arch, release: osRelease() },
    runner: runnerInfo(),
  };
  try {
    for (const tree of [run.a, run.b]) {
      tree.commit = await commitOf(tree.workdir);
      tree.hook = hasShotHook(tree.workdir);
    }
    run.sameBuild = run.a.commit !== "" ? run.a.commit === run.b.commit : run.a.workdir === run.b.workdir;
    const builds = run.sameBuild ? [run.b] : [run.a, run.b];
    for (const tree of builds) if (!(await buildTree(run, tree))) throw new Error("a tree did not build");
    if (run.sameBuild) {
      run.a.binary = run.b.binary;
      run.a.display = run.b.display;
      run.a.hook = run.b.hook;
      run.a.bundles = run.b.bundles;
      note(run, `a and b are the same build (${run.a.commit || run.b.workdir}): one build, one template, and the comparison is itself the same-build control pair`);
    }
    const template = templatePlan(run.sameBuild);
    const seed = template.seedKey === "a" ? run.a : run.b;
    if (!(await seedTree(run, seed))) throw new Error("the template was not seeded");
    if (!(await prepareTree(run, seed))) throw new Error("the template was not prepared");
    for (const tree of [run.a, run.b]) tree.template = seed.template;
    say(`template: one, seeded and prepared by tree ${seed.key}, copied for every launch of both trees (${template.reason})`);
    for (let attemptIndex = 0; attemptIndex < MAX_MEASURE_ATTEMPTS; attemptIndex++) {
      const retry = attemptIndex === 0 ? "" : `-r${attemptIndex + 1}`;
      const samples: Record<"a" | "b" | "controlA" | "controlB", MetricSamples> = { a: {}, b: {}, controlA: {}, controlB: {} };
      const pooled: Record<"a" | "b" | "controlA" | "controlB", number[]> = { a: [], b: [], controlA: [], controlB: [] };
      const undersample: string[] = [];
      say(`measurement attempt ${attemptIndex + 1}/${MAX_MEASURE_ATTEMPTS}`);
      for (const key of ["a", "b"] as const) {
        for (const bundle of run[key].bundles) samples[key][bundle.file.endsWith("main.js") ? BUNDLE_METRICS[0] : BUNDLE_METRICS[1]] = [bundle.bytes];
      }
      for (let index = 0; index < options.warmup; index++) {
        for (const tree of [run.a, run.b]) {
          const label = `warmup-${tree.key}-${index}${retry}`;
          const launched = await launch(run, tree, { label, kind: "warmup", script: timingScript(), data: freshData(run, tree, `warmup-${index}${retry}`), shots: false, hidden: false });
          if (!launched) throw new Error(`the warm-up launch ${label} wrote no result`);
          graded(run, launched, false, undersample);
        }
      }
      for (let index = 0; index < options.samples; index++) {
        for (const tree of [run.a, run.b]) {
          const label = `sample-${tree.key}-${index}${retry}`;
          const launched = await launch(run, tree, { label, kind: "sample", script: timingScript(), data: freshData(run, tree, `sample-${index}${retry}`), shots: false, hidden: false });
          if (!launched) throw new Error(`the measured launch ${label} wrote no result`);
          const sample = graded(run, launched, true, undersample);
          if (!sample) continue;
          engines[tree.key] = sample.reading.engine;
          addSample(samples[tree.key], pooled[tree.key], sample);
        }
      }
      if (!run.sameBuild) {
        for (let index = 0; index < options.samples; index++) {
          for (const key of ["controlA", "controlB"] as const) {
            const label = `${key === "controlA" ? "control-a" : "control-b"}-${index}${retry}`;
            const launched = await launch(run, run.b, { label, kind: "control", script: timingScript(), data: freshData(run, run.b, label), shots: false, hidden: false });
            if (!launched) throw new Error(`the control launch ${label} wrote no result`);
            const sample = graded(run, launched, true, undersample);
            if (!sample) continue;
            addSample(samples[key], pooled[key], sample);
          }
        }
      }

      const attempt = measureAttempt(run.sameBuild, samples, undersample);
      attempts.push(attempt);
      for (const row of attempt.rows) {
        say(
          `${row.name}: A ${spreadLine(row.a)} | B ${spreadLine(row.b)} | ${floorText(row.verdict)} | verdict ${row.verdict.worse ? "WORSE" : "ok"} (${row.verdict.detail})`,
        );
        if (!run.sameBuild) {
          say(
            `${row.name}: control ${spreadLine(row.controlA)} | ${spreadLine(row.controlB)} | ${floorText(row.controlVerdict)} | ${
              row.controlVerdict.worse ? "WORSE" : "ok"
            } (${row.controlVerdict.detail})`,
          );
        }
      }
      const action = measureAction(run.sameBuild, attempts, MAX_MEASURE_ATTEMPTS);
      if (action.action === "remeasure") {
        note(run, `measurement attempt ${attemptIndex + 1}/${MAX_MEASURE_ATTEMPTS}: ${action.why.join("; ")}; discarded, measuring again`);
        continue;
      }
      verdictAttempt = action.attempt;
      verdictShort = attempt.undersample.length > 0;
      verdictPooled = verdictShort ? { a: [], b: [], controlA: [], controlB: [] } : pooled;
      verdictFailures = action.failures;
      const pair = run.sameBuild ? "same-build pair" : "same-build control pair";
      const why =
        attempt.undersample.length > 0
          ? "its frame sample stayed short"
          : attempt.unreadable.length === 0
            ? `its ${pair} reads ok`
            : `its ${pair} reads worse`;
      say(`measurement attempt ${attemptIndex + 1}/${MAX_MEASURE_ATTEMPTS}: the verdict is taken from this attempt (${why})`);
      break;
    }

    for (const state of SHOT_STATES) {
      for (const tree of [run.a, run.b]) {
        const label = `shot-${tree.key}-${state}`;
        const launched = await launch(run, tree, { label, kind: "shot", script: shotScript(state), data: freshData(run, tree, label), shots: true, hidden: false });
        if (!launched) throw new Error(`the shot launch ${label} wrote no result`);
        const reading = gradedShot(run, launched, true);
        if (!reading) continue;
        engines[tree.key] ??= launched.row.engine;
        if (reading.shots === "unbound") {
          shotTally[tree.key].unbound++;
          continue;
        }
        if (reading.shots !== "captured") {
          shotTally[tree.key].failed++;
          launched.row.result = "failed";
          fail(run, `${label}: the page reported shots = ${reading.shots}${launched.row.error === "" ? "" : `: ${launched.row.error}`}`);
          continue;
        }
        if (reading.viewport === null) {
          shotTally[tree.key].failed++;
          launched.row.result = "failed";
          continue;
        }
        const shot = readShot(run, label, state, reading.viewport);
        if (shot) {
          shots[tree.key][state] = shot;
          shotTally[tree.key].captured++;
        } else {
          shotTally[tree.key].failed++;
          launched.row.result = "failed";
        }
      }
    }
    if (!run.sameBuild) {
      for (const state of SHOT_STATES) {
        for (const key of ["controlA", "controlB"] as const) {
          const label = `${key === "controlA" ? "shot-control-a" : "shot-control-b"}-${state}`;
          const launched = await launch(run, run.b, { label, kind: "control-shot", script: shotScript(state), data: freshData(run, run.b, label), shots: true, hidden: false });
          if (!launched) throw new Error(`the control shot launch ${label} wrote no result`);
          const reading = gradedShot(run, launched, true);
          if (!reading) continue;
          if (reading.shots !== "captured") {
            launched.row.result = "failed";
            fail(run, `${label}: the page reported shots = ${reading.shots}${launched.row.error === "" ? "" : `: ${launched.row.error}`}`);
            continue;
          }
          if (reading.viewport === null) {
            launched.row.result = "failed";
            continue;
          }
          const shot = readShot(run, label, state, reading.viewport);
          if (shot) shots[key][state] = shot;
          else launched.row.result = "failed";
        }
      }
    }

    const shotState: Record<"a" | "b", "captured" | "unbound" | "failed"> = { a: "failed", b: "failed" };
    for (const key of ["a", "b"] as const) {
      shotState[key] = shotStateOf(shotTally[key], SHOT_STATES.length);
      if (shotState[key] !== "unbound") continue;
      if (!run[key].hook) note(run, `tree ${key} (${run[key].commit}): shots not-measured (base predates the capture hook)`);
      else fail(run, `tree ${key} (${run[key].display}) carries the capture hook but a shot launch reported it unbound`);
    }

    if (verdictShort) {
      note(run, "the verdict attempt's frame sample stayed short: its rows stay in the attempts block, and the top-level metrics and frames.pooled blocks are empty, so no partial number reads as the comparison's own");
    }
    const metrics = verdictShort ? [] : attempts[verdictAttempt]?.rows ?? [];
    for (const message of verdictFailures) fail(run, message);

    const shotsMeasured = shotState.a === "captured" && shotState.b === "captured";
    const comparison = shotsMeasured ? compareShots(shots.a, shots.b) : { rows: [] as ShotRow[], problems: [] as string[] };
    const controlShots = run.sameBuild ? { rows: [] as ShotRow[], problems: [] as string[] } : compareShots(shots.controlA, shots.controlB);
    const controlCompared = !run.sameBuild && controlShots.rows.every((row) => row.a !== null && row.b !== null);
    for (const problem of comparison.problems) fail(run, problem);
    if (!run.sameBuild) {
      for (const problem of controlShots.problems) fail(run, `control pair: ${problem}`);
      for (const row of controlShots.rows) {
        if (row.a === null || row.b === null) continue;
        if (!row.identical) fail(run, `control pair: state ${row.state} is not byte-identical across two launches of one build: the capture is nondeterministic`);
      }
    }
    let allowed: string[] = [];
    if (shotsMeasured) {
      const file = resolve(OWN_TREE, VISUAL_ALLOWLIST);
      if (!existsSync(file)) {
        fail(run, `${VISUAL_ALLOWLIST} is missing`);
      } else {
        const allow = readVisualAllowlist(readFileSync(file, "utf8"));
        if ("error" in allow) fail(run, allow.error);
        else {
          const findings = visualFindings(comparison.rows, allow.entries, SHOT_SCOPE, options.branch);
          for (const line of findings.findings) fail(run, line);
          for (const line of findings.stale) fail(run, line);
          allowed = findings.allowed;
        }
      }
    } else {
      note(run, `shots compared: no (${shotState.a === "captured" ? "the base" : `tree a ${shotState.a}`} / ${shotState.b === "captured" ? "the head" : `tree b ${shotState.b}`})`);
    }

    const identical = comparison.rows.filter((row) => row.identical).length;
    const controlIdentical = controlShots.rows.filter((row) => row.identical).length;
    const guards = guardsSummary(run);
    Object.assign(record, {
      tool: "frontend-bench",
      version: 1,
      mode: "compare",
      label: options.label,
      method: {
        samples: options.samples,
        warmup: options.warmup,
        contentSize: CONTENT_SIZE,
        alternation: "A then B, launch by launch, serially in this job",
        control: run.sameBuild
          ? "a and b are the same commit: the comparison above is the same-build pair"
          : `two interleaved sets of ${options.samples} launches of the B build, after the comparison phase`,
        attempts: `up to ${MAX_MEASURE_ATTEMPTS} measurement attempts, fresh A, B and control launches per attempt, the same rules on every OS: an attempt whose same-build pair reads worse, or whose page returned fewer than ${MIN_FRAME_DURATIONS} frame durations, is discarded and measured again, the verdict is the first attempt whose pair reads ok and whose every launch supplied a sample, and a readable attempt's WORSE verdict is final; when the attempt that would supply the verdict stays short the run fails naming each attempt's outcome and observed count (Q-0019-02, owner decision 2026-11-26)`,
        verdict: VERDICT_RULE,
        guards: `${GUARD_RULE}; a launch whose guard fails records no sample; ${PREPARE_GUARDS_WHY}`,
        metrics: METRIC_NOTES,
        shots: {
          states: SHOT_STATES,
          how: "one visible launch per state and per side, the desktop-ux settle style (desktop/web/styles/motion.css:12) extended over the runner's cursor and this launch's own measurements: animations, transitions and the caret off, hit-testing inert (no driver step uses the pointer, so a window under the cursor cannot capture the hovered rendering — on Feedback a hovered option lights its own evidence, not the key's), the clock readouts, the answered-in chip's elapsed time and the reply's measured latency pinned, and the send's own budget re-read awaited before the capture; each shot records the page's css size and devicePixelRatio and the PNG's own pixel size (its IHDR), and a page area that is not the audited one fails the shot",
          a: shotState.a,
          b: shotState.b,
          allowlist: VISUAL_ALLOWLIST,
          scope: SHOT_SCOPE,
          branch: options.branch,
          branchHow:
            "an allowlist entry scoped to another branch, or to any branch when this run has none, neither allows a difference nor reads as stale (Q-0022-06)",
        },
      },
      template: { seededBy: seed.key, preparedBy: seed.key, trees: 1, reason: template.reason },
      control: run.sameBuild
        ? { samples: "none", why: "a and b are the same commit: the A/B columns above are two interleaved sets of one build and are themselves this run's same-build pair, so controlA/controlB carry no samples" }
        : { samples: `two interleaved sets of ${options.samples} launches of the B build`, why: null },
      attempts: {
        max: MAX_MEASURE_ATTEMPTS,
        used: attempts.length,
        verdict: verdictAttempt + 1,
        why: `the verdict is taken from the first measurement attempt whose same-build pair reads ok and whose launches all supplied a frame sample; an attempt whose pair reads worse, or whose page returned fewer than ${MIN_FRAME_DURATIONS} frame durations, is discarded and measured again, up to the bound, every attempt's numbers and short count stay below, and frames.pooled is the verdict attempt's own -- empty, like metrics, when that attempt's frame sample stayed short (Q-0019-02, owner decision 2026-11-26)`,
        rows: attemptsRecord(attempts),
      },
      trees: {
        a: { root: run.a.root, commit: run.a.commit, binary: run.a.display, shotHook: run.a.hook, userAgent: engines.a ?? "", bundles: run.a.bundles },
        b: { root: run.b.root, commit: run.b.commit, binary: run.b.display, shotHook: run.b.hook, userAgent: engines.b ?? "", bundles: run.b.bundles },
      },
      launches: {
        ...launchPlan({ samples: options.samples, warmup: options.warmup, sameBuild: run.sameBuild, attempts: Math.max(1, attempts.length) }),
        total: run.launches,
        rows: run.rows,
      },
      guards,
      metrics,
      frames: {
        pooled: Object.fromEntries(Object.entries(verdictPooled).map(([key, values]) => [key, summariseFrames(values)])),
      },
      shots: {
        dir: options.shots,
        rows: comparison.rows.map((row) => ({
          state: row.state,
          a: row.a,
          b: row.b,
          identical: row.identical,
          allowed: allowed.some((line) => line.includes(` ${row.state} `)),
          os: SHOT_SCOPE,
        })),
        identical: shotsMeasured ? identical : null,
        why: shotsMeasured ? null : `shots not compared: A ${shotState.a}, B ${shotState.b}`,
        control: run.sameBuild
          ? { rows: [], identical: null, why: "the A/B rows above are this run's same-build pair" }
          : controlCompared
            ? { rows: controlShots.rows.map((row) => ({ state: row.state, identical: row.identical })), identical: controlIdentical, why: null }
            : { rows: [], identical: null, why: "the control pair's captures are not all in the record: each rejected control launch is in failures" },
        allowed,
      },
      notes: run.notes,
      failures: run.failures,
      ok: run.failures.length === 0,
    });

    say(`${options.label || "compare run"}`);
    say(`A ${run.a.root} ${run.a.commit} (shots ${shotState.a}); B ${run.b.root} ${run.b.commit} (shots ${shotState.b})`);
    say(`engine ${engineLine(engines)}`);
    say(`launches ${run.launches}; guards checked ${guards.checked}, failed ${guards.failed}, not measured ${guards.notMeasured}; ${cadenceLine(run)}`);
    if (engines.a && engines.b && engines.a !== engines.b) say("the two trees report different engines: only a warning, the matrices do not pin one Chromium build");
    say(`allowlist scope: ${SHOT_SCOPE}${options.branch === "" ? ", no branch passed: branch-scoped entries are inert" : ` on ${options.branch}`}`);
    if (shotsMeasured) say(`shots: ${identical}/${comparison.rows.length} state(s) byte-identical between A and B`);
    else say(`shots: not compared (A ${shotState.a}, B ${shotState.b})`);
    if (!run.sameBuild) {
      say(
        controlCompared
          ? `shots of the control pair: ${controlIdentical}/${controlShots.rows.length} state(s) byte-identical`
          : "shots of the control pair: not compared (the control launches' captures are in failures)",
      );
    }
    for (const line of allowed) say(`allowed: ${line}`);
    for (const line of run.notes) say(`note: ${line}`);
  } catch (error) {
    fail(run, error instanceof Error ? error.message : String(error));
  } finally {
    checkRunShape(run, launchPlan({ samples: options.samples, warmup: options.warmup, sameBuild: run.sameBuild, attempts: Math.max(1, attempts.length) }));
    Object.assign(record, { failures: run.failures, ok: run.failures.length === 0, seconds: Math.round((Date.now() - started.getTime()) / 1000) });
    writeRecord(run, record);
    if (run.failures.length === 0) say(`OK: ${run.launches} launch(es), ${run.guards.checked} guard check(s), 0 failures`);
    else say(`FAIL: ${run.failures.length} failure(s)`);
    await closeRun(run);
  }
  return run.failures.length === 0 ? 0 : 1;
}

function selfCheck(): number {
  let failed = 0;
  const cases = selfCheckCases();
  for (const item of cases) {
    let problem: string | null;
    try {
      problem = item.check();
    } catch (error) {
      problem = `threw: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (problem === null) console.log(`[self-check] ${item.name}: pass`);
    else {
      failed += 1;
      console.log(`[self-check] ${item.name}: FAIL — ${problem}`);
    }
  }
  console.log(`[self-check] ${cases.length - failed} of ${cases.length} case(s) passed`);
  return failed === 0 ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseBenchArgs(argv);
  if (options.mode === "help") {
    console.log(USAGE);
    return 0;
  }
  if (options.mode === "error") {
    console.error(`frontend-bench: ${options.error}\n\n${USAGE}`);
    return 2;
  }
  if (options.mode === "self-check") return selfCheck();
  const stale = staleShotsDirectory(options.shots);
  if (stale !== null) {
    console.error(`frontend-bench: ${stale}`);
    return 2;
  }
  say(`${options.mode} start`);
  return options.mode === "smoke" ? runSmoke(options) : runCompare(options);
}

await runMain("frontend-bench", main);
