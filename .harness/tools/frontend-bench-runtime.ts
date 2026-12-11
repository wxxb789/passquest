import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  allowScope,
  CONTENT_SIZE,
  GUARD_RULE,
  guardProblems,
  loafTotals,
  pngSize,
  PREPARE_GUARDS_WHY,
  prepareScript,
  READY_METRIC,
  readLaunch,
  readLoaf,
  readShotLaunch,
  recordShapeProblems,
  summariseFrames,
  viewportProblems,
} from "../lib/bench.ts";
import type {
  BenchOptions,
  BuiltFile,
  GuardReading,
  LaunchPlan,
  LaunchReading,
  LoafTotals,
  MetricSamples,
  ShotRecord,
  Spread,
  TitlebarReading,
  ViewportReading,
} from "../lib/bench.ts";
import { buildDesktop, FRONTEND_DIST, removeTree } from "../lib/desktop.ts";
import { chatReply, cliJson, launchPage, STUB_CREDENTIAL_ENV, STUB_MODEL, startProviderStub, writeStubRegistry } from "../lib/desktop-page.ts";
import type { Check, Launched, ProviderStub } from "../lib/desktop-page.ts";
import { buildCLI } from "../lib/go.ts";
import { sha256Hex } from "../lib/hash.ts";
import { field, stringField } from "../lib/json.ts";
import { executable, run, tail } from "../lib/process.ts";
import { context, resolve } from "../lib/repo.ts";
import { seedReviewedSource } from "../lib/reviewed-source.ts";

const OUTPUT_TAIL_LINES = 60;
/** A visible window's WebView2 helpers can take longer than a gate's 10 s to exit on a slow machine. */
const ORPHAN_GRACE_MS = 30_000;
/** Nothing listens on port 1: the app's Anki probe reports "not running" at once instead of waiting on a socket. */
const UNREACHABLE_ANKI = "http://127.0.0.1:1";
const COACH_REPLY = "Check the notice: which option states the Saturday closing time?";
export const SHOT_SCOPE = allowScope(process.platform);

/**
 * Twenty-eight pages, four questions on page 1: the unseen pool Q-0009-03 wants (20 qualifying
 * items) has room for the prepare's attempts, its three run items and the later launches' practice.
 */
const SEED_PAGES = 28;
const SEED_FIRST_PAGE_QUESTIONS = 4;
/** Smaller than this a PNG cannot hold a rendered 1280x800 page. */
const MIN_SHOT_BYTES = 4096;

interface Tree {
  key: "a" | "b";
  root: string;
  workdir: string;
  binary: string;
  display: string;
  commit: string;
  hook: boolean;
  bundles: BuiltFile[];
  template: string;
}

type LaunchKind = "prepare" | "warmup" | "sample" | "control" | "shot" | "control-shot";

interface LaunchRow {
  label: string;
  tree: "a" | "b";
  kind: LaunchKind;
  hidden: boolean;
  engine: string;
  guards: GuardReading | null;
  guardsWhy: string;
  loaf: LoafTotals | null;
  metrics: Record<string, number> | null;
  shots: string;
  titlebar: TitlebarReading | null;
  error: string;
  result: "ok" | "guard-failed" | "undersampled" | "failed" | "no result";
}

export interface Run {
  options: BenchOptions;
  temp: string;
  provider: ProviderStub;
  registry: string;
  key: string;
  failures: string[];
  launches: number;
  guards: { checked: number; failed: number };
  rows: LaunchRow[];
  seeds: string[];
  a: Tree;
  b: Tree;
  sameBuild: boolean;
  notes: string[];
}

export const say = (line: string): void => {
  console.log(`frontend-bench: ${line}`);
};

export function fail(run: Run, message: string): void {
  run.failures.push(message);
  console.error(`frontend-bench: FAIL ${message}`);
}

export function note(run: Run, message: string): void {
  run.notes.push(message);
  say(message);
}

export async function commitOf(workdir: string): Promise<string> {
  const result = await run(executable("git"), ["rev-parse", "HEAD"], { cwd: workdir });
  return result.code === 0 ? result.stdout.trim() : "";
}

export function hasShotHook(workdir: string): boolean {
  const file = path.join(workdir, "internal", "desktop", "smoke.go");
  if (!existsSync(file)) return false;
  const source = readFileSync(file, "utf8");
  return source.includes("PASSQUEST_DESKTOP_SHOT_DIR") && source.includes("SmokeShot");
}

function treeOf(key: "a" | "b", root: string, temp: string): Tree {
  const workdir = path.resolve(root);
  return {
    key,
    root,
    workdir,
    binary: path.join(workdir, "build", "desktop", executable("passquest-desktop")),
    display: path.join(root, "build", "desktop", executable("passquest-desktop")),
    commit: "",
    hook: false,
    bundles: [],
    template: path.join(temp, key, "template", "data"),
  };
}

function printTail(launched: Launched): void {
  const text = tail(launched.output, OUTPUT_TAIL_LINES);
  if (text !== "") console.error(`frontend-bench: the launch's last ${OUTPUT_TAIL_LINES} output lines:\n${text}`);
}

export interface Started {
  launched: Launched;
  startedAt: number;
  row: LaunchRow;
}

export interface LaunchSpec {
  label: string;
  kind: LaunchKind;
  script: string;
  data: string;
  shots: boolean;
  hidden?: boolean;
}

export async function launch(run: Run, tree: Tree, spec: LaunchSpec): Promise<Started | null> {
  const dir = path.join(run.temp, "launches", spec.label);
  mkdirSync(dir, { recursive: true });
  run.launches++;
  const row: LaunchRow = { label: spec.label, tree: tree.key, kind: spec.kind, hidden: spec.hidden !== false, engine: "", guards: null, guardsWhy: spec.kind === "prepare" ? PREPARE_GUARDS_WHY : "", loaf: null, metrics: null, shots: "", titlebar: null, error: "", result: "no result" };
  run.rows.push(row);
  const env: Record<string, string> = {
    PASSQUEST_DESKTOP_DATA: spec.data,
    PASSQUEST_DESKTOP_SECRET_SERVICE: `passquest-bench-${process.pid}-${run.launches}`,
    PASSQUEST_DESKTOP_CONTENT_SIZE: CONTENT_SIZE,
    PASSQUEST_PROVIDER_REGISTRY: run.registry,
    PASSQUEST_ANKI_ENDPOINT: UNREACHABLE_ANKI,
    [STUB_CREDENTIAL_ENV]: run.key,
  };
  if (spec.shots) {
    const shotDir = path.join(run.options.shots, spec.label);
    mkdirSync(shotDir, { recursive: true });
    env.PASSQUEST_DESKTOP_SHOT_DIR = shotDir;
  }
  const check: Check = (condition, message) => {
    if (!condition) fail(run, message);
    return condition;
  };
  const startedAt = Date.now();
  const launched = await launchPage({
    binary: tree.binary,
    cwd: tree.workdir,
    dir,
    label: spec.label,
    header: `frontend-bench: ${spec.label} (tree ${tree.key})`,
    where: `frontend-bench ${spec.label}`,
    script: spec.script,
    hidden: spec.hidden,
    orphanGraceMs: ORPHAN_GRACE_MS,
    env,
    check,
  });
  if (!launched) {
    say(`${spec.label}: the app wrote no result; the harness printed the app's own tail above`);
    return null;
  }
  return { launched, startedAt, row };
}

function countGuard(run: Run, label: string, guards: GuardReading | null, strict: boolean): string[] {
  run.guards.checked++;
  const problems = guardProblems(guards).map((message) => `${label}: guard failed: ${message}`);
  if (problems.length > 0) run.guards.failed++;
  if (!strict) return [];
  return problems;
}

export function guardsSummary(run: Run): { rule: string; checked: number; failed: number; notMeasured: number } {
  return { rule: GUARD_RULE, checked: run.guards.checked, failed: run.guards.failed, notMeasured: run.rows.filter((row) => row.guards === null).length };
}

export function graded(run: Run, started: Started, strict: boolean, undersample: string[]): { reading: LaunchReading; metrics: Record<string, number> } | null {
  const label = started.row.label;
  const { reading, problems, framesShort } = readLaunch(started.launched.value);
  if (!reading) {
    fail(run, `${label}: ${problems.join("; ")}`);
    started.row.result = "failed";
    printTail(started.launched);
    return null;
  }
  started.row.engine = reading.engine;
  started.row.guards = reading.guards;
  started.row.loaf = loafTotals(reading.loaf);
  const guardMessages = countGuard(run, label, reading.guards, strict);
  if (reading.guardsFailed) {
    started.row.result = "guard-failed";
    for (const message of guardMessages.length > 0 ? guardMessages : [`${label}: guard failed`]) {
      if (strict) fail(run, message);
      else say(`${message} (discarded warm-up)`);
    }
    printTail(started.launched);
    return null;
  }
  const metrics: Record<string, number> = { ...reading.metrics, [READY_METRIC]: reading.readyAt - started.startedAt };
  started.row.metrics = metrics;
  const viewportMessages = viewportProblems(label, reading.viewport);
  if (viewportMessages.length > 0) {
    started.row.result = "failed";
    for (const message of viewportMessages) {
      if (strict) fail(run, message);
      else say(`${message} (discarded warm-up)`);
    }
    return null;
  }
  if (framesShort !== null) {
    started.row.result = "undersampled";
    undersample.push(`${label}: ${problems.join("; ")}`);
    say(`${label}: ${problems.join("; ")}: the frame sample is short, so this attempt is not readable`);
    printTail(started.launched);
    return null;
  }
  started.row.result = "ok";
  return { reading, metrics };
}

export function gradedShot(run: Run, started: Started, strict: boolean): { viewport: ViewportReading | null; shots: string; readyAt: number } | null {
  const label = started.row.label;
  const { reading, problems } = readShotLaunch(started.launched.value);
  if (problems.length > 0 || !reading) {
    fail(run, `${label}: ${problems.join("; ")}`);
    started.row.result = "failed";
    printTail(started.launched);
    return null;
  }
  started.row.engine = reading.engine;
  started.row.guards = reading.guards;
  started.row.shots = reading.shots;
  started.row.error = reading.error ?? "";
  started.row.loaf = loafTotals(reading.loaf);
  started.row.titlebar = reading.titlebar;
  const guardMessages = countGuard(run, label, reading.guards, strict);
  if (reading.guardsFailed) {
    started.row.result = "guard-failed";
    for (const message of guardMessages.length > 0 ? guardMessages : [`${label}: guard failed`]) {
      if (strict) fail(run, message);
      else say(`${message} (discarded warm-up)`);
    }
    printTail(started.launched);
    return null;
  }
  const viewport = reading.viewport;
  const viewportMessages = viewportProblems(label, viewport);
  if (viewportMessages.length > 0) {
    started.row.result = "failed";
    for (const message of viewportMessages) {
      if (strict) fail(run, message);
      else say(`${message} (discarded warm-up)`);
    }
  } else {
    started.row.result = "ok";
  }
  return { viewport, shots: reading.shots, readyAt: reading.readyAt };
}

export function readShot(run: Run, label: string, state: string, viewport: ViewportReading): ShotRecord | null {
  const relative = `${label}/${state}.png`;
  const file = path.join(run.options.shots, relative);
  if (!existsSync(file)) {
    fail(run, `${label}: the page captured ${state} but ${relative} does not exist`);
    return null;
  }
  const bytes = readFileSync(file);
  if (bytes.length < MIN_SHOT_BYTES) {
    fail(run, `${label}: ${relative} is ${bytes.length} bytes, too small for a rendered 1280x800 page`);
    return null;
  }
  const pixels = pngSize(bytes);
  if (!pixels) {
    fail(run, `${label}: ${relative} is not a PNG with a readable IHDR header`);
    return null;
  }
  const geometry = { cssWidth: viewport.width, cssHeight: viewport.height, dpr: viewport.dpr, pxWidth: pixels.width, pxHeight: pixels.height };
  return { file: relative, bytes: bytes.length, sha256: sha256Hex(bytes), geometry };
}

export async function buildTree(run: Run, tree: Tree): Promise<boolean> {
  const build = await buildDesktop(context(tree.workdir), tree.binary);
  if (!build.ok) {
    fail(run, `tree ${tree.key}: ${build.failures.join("; ")}`);
    return false;
  }
  if (!existsSync(tree.binary)) {
    fail(run, `tree ${tree.key}: the build wrote no binary at ${tree.display}`);
    return false;
  }
  tree.bundles = [];
  for (const name of ["main.js", "main.css"] as const) {
    const file = resolve(tree.workdir, `${FRONTEND_DIST}/${name}`);
    if (!existsSync(file)) {
      fail(run, `tree ${tree.key}: the bundle step wrote no ${FRONTEND_DIST}/${name}`);
      return false;
    }
    const bytes = readFileSync(file);
    tree.bundles.push({ file: `${FRONTEND_DIST}/${name}`, bytes: bytes.length, sha256: sha256Hex(bytes) });
  }
  return true;
}

export async function seedTree(run: Run, tree: Tree): Promise<boolean> {
  run.seeds.push(tree.key);
  const built = await buildCLI(context(tree.workdir));
  if ("failure" in built) {
    fail(run, `tree ${tree.key}: go build ./cmd/passquest failed\n${tail(built.failure)}`);
    return false;
  }
  const cli = built.binary;
  mkdirSync(tree.template, { recursive: true });
  const database = path.join(tree.template, "passquest.sqlite");
  const call = (args: string[]) =>
    cliJson(cli, database, tree.workdir, args, { PASSQUEST_PROVIDER_REGISTRY: run.registry, [STUB_CREDENTIAL_ENV]: run.key });
  const check: Check = (condition, message) => {
    if (!condition) fail(run, message);
    return condition;
  };
  const source = await seedReviewedSource(call, check, path.join(run.temp, tree.key, "source"), SEED_PAGES, SEED_FIRST_PAGE_QUESTIONS, true);
  if (!source) return false;
  for (const args of [
    ["model", "test", STUB_MODEL],
    ["model", "use", STUB_MODEL],
  ]) {
    const result = await call(args);
    if (result.code !== 0) {
      fail(run, `tree ${tree.key}: passquest ${args.join(" ")} exit = ${result.code}: ${tail(result.stderr, 4)}`);
      return false;
    }
  }
  return true;
}

export async function prepareTree(run: Run, tree: Tree): Promise<boolean> {
  const started = await launch(run, tree, { label: `prepare-${tree.key}`, kind: "prepare", script: prepareScript(), data: tree.template, shots: false });
  if (!started) return false;
  const value = started.launched.value;
  if (started.launched.value === undefined || !(typeof value === "object" && value !== null && Reflect.get(value, "prepared") === true)) {
    fail(run, `tree ${tree.key}: the prepare launch returned ${JSON.stringify(value)}`);
    started.row.result = "failed";
    printTail(started.launched);
    return false;
  }
  started.row.engine = stringField(field(value, "engine"), "userAgent") ?? "";
  started.row.loaf = loafTotals(readLoaf(field(value, "loaf")));
  started.row.result = "ok";
  return true;
}

export function freshData(run: Run, tree: Tree, label: string): string {
  const data = path.join(run.temp, "data", `${tree.key}-${label}`);
  mkdirSync(path.dirname(data), { recursive: true });
  cpSync(tree.template, data, { recursive: true });
  return data;
}

export function runnerInfo(): Record<string, string> {
  const info: Record<string, string> = {};
  for (const name of ["RUNNER_OS", "RUNNER_ARCH", "ImageOS", "ImageVersion"]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") info[name] = value;
  }
  return info;
}

/** A non-empty --shots directory is refused, never cleared: a PNG from an earlier run could otherwise be read as this run's. */
export function staleShotsDirectory(dir: string): string | null {
  if (!existsSync(dir)) return null;
  if (!statSync(dir).isDirectory()) return `--shots ${dir} exists and is not a directory`;
  const entries = readdirSync(dir);
  if (entries.length === 0) return null;
  return `--shots ${dir} already exists and is not empty (${entries.length} entries): a PNG from an earlier run could be read as this run's; remove it or pass a fresh directory`;
}

export function newRun(options: BenchOptions): Run {
  const temp = mkdtempSync(path.join(tmpdir(), "passquest-frontend-bench-"));
  const provider = startProviderStub();
  provider.respond = () => chatReply(COACH_REPLY);
  const registry = path.join(temp, "registry.json");
  writeStubRegistry(registry, provider.endpoint);
  mkdirSync(options.shots, { recursive: true });
  return {
    options,
    temp,
    provider,
    registry,
    key: `sk-bench-${randomBytes(12).toString("hex")}`,
    failures: [],
    launches: 0,
    guards: { checked: 0, failed: 0 },
    rows: [],
    seeds: [],
    a: treeOf("a", options.mode === "smoke" ? options.root : options.aRoot, temp),
    b: treeOf("b", options.mode === "smoke" ? options.root : options.bRoot, temp),
    sameBuild: false,
    notes: [],
  };
}

export async function closeRun(run: Run): Promise<void> {
  run.provider.stop();
  if (!(await removeTree(run.temp))) say(`could not delete the temporary tree ${run.temp}`);
}

export function spreadLine(spread: Spread | null): string {
  if (!spread) return "no samples";
  const r = (value: number) => Math.round(value * 100) / 100;
  return `n=${spread.n} min=${r(spread.min)} q1=${r(spread.q1)} med=${r(spread.median)} q3=${r(spread.q3)} max=${r(spread.max)}`;
}

export function cadenceLine(run: Run): string {
  const readings = run.rows.flatMap((row) => (row.guards === null ? [] : [row.guards]));
  const ticks = readings.map((reading) => reading.ticks);
  const elapsed = readings.map((reading) => Math.round(reading.elapsedMs));
  if (ticks.length === 0) return "no guard reading";
  return `ticks ${Math.min(...ticks)}..${Math.max(...ticks)}, elapsed ${Math.min(...elapsed)}..${Math.max(...elapsed)} ms`;
}

export function writeRecord(run: Run, record: Record<string, unknown>): void {
  writeFileSync(run.options.out, `${JSON.stringify(record, null, 2)}\n`);
  say(`record written to ${run.options.out}`);
}

export function engineLine(trees: Record<string, string>): string {
  return Object.entries(trees)
    .map(([key, userAgent]) => `${key.toUpperCase()} ${userAgent}`)
    .join(" | ");
}

export function addSample(samples: MetricSamples, pooled: number[], sample: { reading: LaunchReading; metrics: Record<string, number> }): void {
  pooled.push(...sample.reading.frames);
  for (const [name, value] of Object.entries(sample.metrics)) (samples[name] ??= []).push(value);
  const summary = summariseFrames(sample.reading.frames);
  if (!summary) return;
  (samples["frames.median"] ??= []).push(summary.median);
  (samples["frames.p95"] ??= []).push(summary.p95);
  (samples["frames.longest"] ??= []).push(summary.longest);
}

export function checkRunShape(run: Run, plan: LaunchPlan): void {
  for (const problem of recordShapeProblems({ seeds: run.seeds, rows: run.rows, launches: run.launches, plan })) fail(run, problem);
}
