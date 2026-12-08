import { release as osRelease } from "node:os";

import {
  CONTENT_SIZE,
  GUARD_RULE,
  PREPARE_GUARDS_WHY,
  SHOT_STATES,
  shotScript,
  smokeLaunchPlan,
} from "../lib/bench.ts";
import type { BenchOptions, ShotRecord } from "../lib/bench.ts";
import {
  buildTree,
  checkRunShape,
  closeRun,
  commitOf,
  fail,
  freshData,
  gradedShot,
  guardsSummary,
  hasShotHook,
  launch,
  newRun,
  prepareTree,
  readShot,
  runnerInfo,
  say,
  seedTree,
  SHOT_SCOPE,
  writeRecord,
} from "./frontend-bench-runtime.ts";

export async function runSmoke(options: BenchOptions): Promise<number> {
  const run = newRun(options);
  const started = new Date();
  const plan = smokeLaunchPlan();
  const shots: Record<string, ShotRecord> = {};
  const ready: Record<string, number> = {};
  let engine = "";
  const record: Record<string, unknown> = {
    tool: "frontend-bench",
    version: 1,
    mode: "smoke",
    label: options.label,
    startedAt: started.toISOString(),
    platform: { os: process.platform, arch: process.arch, release: osRelease() },
    runner: runnerInfo(),
  };
  try {
    const tree = run.b;
    tree.commit = await commitOf(tree.workdir);
    tree.hook = hasShotHook(tree.workdir);
    if (!(await buildTree(run, tree))) throw new Error("the tree did not build");
    if (!tree.hook) throw new Error(`${tree.root} carries no capture hook (internal/desktop/smoke.go)`);
    if (!(await seedTree(run, tree))) throw new Error("the tree's template was not seeded");
    if (!(await prepareTree(run, tree))) throw new Error("the tree's template was not prepared");
    for (const state of SHOT_STATES) {
      const label = `smoke-${state}`;
      const launched = await launch(run, tree, { label, kind: "shot", script: shotScript(state), data: freshData(run, tree, label), shots: true, hidden: false });
      if (!launched) throw new Error(`the smoke launch ${label} wrote no result`);
      const reading = gradedShot(run, launched, true);
      if (!reading) continue;
      engine ||= launched.row.engine;
      ready[state] = reading.readyAt - launched.startedAt;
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
      if (shot) shots[state] = shot;
      else launched.row.result = "failed";
    }
    const guards = guardsSummary(run);
    Object.assign(record, {
      tool: "frontend-bench",
      version: 1,
      mode: "smoke",
      label: options.label,
      template: { seededBy: tree.key, preparedBy: tree.key, trees: 1, reason: "the render smoke's one tree seeds and prepares its own template" },
      method: {
        contentSize: CONTENT_SIZE,
        guards: `${GUARD_RULE}; ${PREPARE_GUARDS_WHY}`,
        states: SHOT_STATES,
        how: "one visible launch per state of one build: the Linux job proves the states render, and compares no numbers; the same settle as the comparison run (hit-testing inert, the live readouts pinned, the send's budget re-read awaited before the capture)",
      },
      trees: { b: { root: tree.root, commit: tree.commit, binary: tree.display, shotHook: tree.hook, userAgent: engine, bundles: tree.bundles } },
      launches: { ...plan, total: run.launches, rows: run.rows },
      guards,
      readyMs: ready,
      shots: { dir: options.shots, rows: SHOT_STATES.map((state) => ({ state, b: shots[state] ?? null, identical: false, os: SHOT_SCOPE })) },
      notes: run.notes,
      failures: run.failures,
      ok: run.failures.length === 0,
    });
    say(`${options.label || "render smoke"} on ${tree.root} (${tree.commit})`);
    say(`engine ${engine}`);
    say(`launches ${run.launches}; guards checked ${guards.checked}, failed ${guards.failed}, not measured ${guards.notMeasured}`);
    say(`readyMs ${SHOT_STATES.map((state) => `${state}=${ready[state] ?? "-"}`).join(" ")}`);
    say(`shots ${SHOT_STATES.filter((state) => shots[state]).length}/${SHOT_STATES.length} written`);
    const rooms = run.rows.flatMap((row) => {
      const titlebar = row.titlebar;
      return titlebar === null ? [] : [`${row.label} ${titlebar.room.height}/${titlebar.room.left}/${titlebar.room.right}/${titlebar.room.bottom}${titlebar.marker ? " marker" : ""}`];
    });
    say(`titlebar rooms ${rooms.join("; ")}`);
  } catch (error) {
    fail(run, error instanceof Error ? error.message : String(error));
  } finally {
    checkRunShape(run, plan);
    Object.assign(record, { failures: run.failures, ok: run.failures.length === 0, seconds: Math.round((Date.now() - started.getTime()) / 1000) });
    writeRecord(run, record);
    if (run.failures.length === 0) say(`OK: ${run.launches} launch(es), ${run.guards.checked} guard check(s), 0 failures`);
    else say(`FAIL: ${run.failures.length} failure(s)`);
    await closeRun(run);
  }
  return run.failures.length === 0 ? 0 : 1;
}
