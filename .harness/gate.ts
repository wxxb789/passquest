#!/usr/bin/env bun
import path from "node:path";

import { gateGroups, gates } from "./gates/index.ts";
import { groupProblems, unpinnedWorkflowActions, workflowGroups } from "./lib/gate-groups.ts";
import { canonicalPath } from "./lib/process.ts";
import { context, resolve } from "./lib/repo.ts";
import type { Gate, GateContext, GateResult, GateStatus } from "./lib/types.ts";

export interface ParsedGateArgs {
  group?: string;
  list: boolean;
  json: boolean;
}

export interface RecordedGateCheck {
  id: string;
  title: string;
  status: "PASS" | "FAIL" | "SKIP" | "BOUNDARY";
  detail: string;
  failures: string[];
  ms: number;
  executed: boolean;
}

export interface GateJsonReport {
  schema_version: 1;
  ok: boolean;
  partial: string[];
  checks: Array<{
    id: string;
    status: "PASS" | "FAIL" | "SKIP" | "BOUNDARY";
    detail: string;
    ms: number;
  }>;
}

export interface RunnerVerdict {
  ok: boolean;
  exitCode: 0 | 1;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  boundary: number;
  partial: string[];
  checks: RecordedGateCheck[];
  verdictLine: string;
}

export function parseGateArgs(
  args: readonly string[],
  groups: Record<string, readonly Gate[]>,
): { ok: true; value: ParsedGateArgs } | { ok: false; error: string } {
  const declared = Object.keys(groups);
  const usage = `usage: bun run gate [--group <${declared.join("|")}>] [--list] [--json]`;
  let group: string | undefined;
  let list = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--list") {
      list = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--group") {
      const value = args[++i];
      if (!value || value.startsWith("-")) {
        return { ok: false, error: `${usage}; missing value for --group` };
      }
      if (group !== undefined) {
        return { ok: false, error: `${usage}; duplicate --group` };
      }
      group = value;
    } else if (arg.startsWith("--group=")) {
      const value = arg.slice("--group=".length);
      if (!value) return { ok: false, error: `${usage}; missing value for --group` };
      if (group !== undefined) return { ok: false, error: `${usage}; duplicate --group` };
      group = value;
    } else {
      return { ok: false, error: `${usage}; got: ${args.join(" ")}` };
    }
  }
  if (group !== undefined && !Object.hasOwn(groups, group)) {
    return { ok: false, error: `unknown gate group "${group}"; declared groups: ${declared.join(", ")}` };
  }
  return { ok: true, value: { group, list, json } };
}

function upperStatus(status: GateStatus): "PASS" | "FAIL" | "SKIP" | "BOUNDARY" {
  return status.toUpperCase() as "PASS" | "FAIL" | "SKIP" | "BOUNDARY";
}

/**
 * Evaluates a single gate result against the §5 verdict contract: required gates
 * returning `skip` or `boundary` are rewritten to `FAIL`; optional gates keep
 * `SKIP`/`BOUNDARY` and mark `executed: false`.
 */
export function normalizeGateResult(gate: Gate, raw: GateResult, ms: number): RecordedGateCheck {
  const roundedMs = Math.round(ms);
  if (raw.status === "pass") {
    return {
      id: gate.id,
      title: gate.title,
      status: "PASS",
      detail: raw.detail ?? "",
      failures: [],
      ms: roundedMs,
      executed: true,
    };
  }
  if (raw.status === "fail") {
    return {
      id: gate.id,
      title: gate.title,
      status: "FAIL",
      detail: raw.detail ?? "",
      failures: raw.failures ?? [],
      ms: roundedMs,
      executed: true,
    };
  }
  const reason = raw.skipReason ?? raw.detail ?? "no reason";
  if (gate.optional === true) {
    return {
      id: gate.id,
      title: gate.title,
      status: upperStatus(raw.status),
      detail: reason,
      failures: [],
      ms: roundedMs,
      executed: false,
    };
  }
  return {
    id: gate.id,
    title: gate.title,
    status: "FAIL",
    detail: `required gate returned ${upperStatus(raw.status)}: ${reason}`,
    failures: [`required gate ${gate.id} returned ${upperStatus(raw.status)} (${reason})`],
    ms: roundedMs,
    executed: true,
  };
}

/**
 * Computes the §5/§6 verdict from normalized checks:
 * - Any `FAIL` fails the run.
 * - Zero executed checks (`executed === 0`) fails closed.
 * - Optional `SKIP`/`BOUNDARY` with at least one executed check yields
 *   `GATE: PASS (partial: <ids>)`.
 */
export function evaluateVerdict(checks: RecordedGateCheck[]): RunnerVerdict {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let boundary = 0;
  let executed = 0;
  const partial: string[] = [];
  for (const check of checks) {
    if (check.executed) executed++;
    switch (check.status) {
      case "PASS":
        passed++;
        break;
      case "FAIL":
        failed++;
        break;
      case "SKIP":
        skipped++;
        partial.push(check.id);
        break;
      case "BOUNDARY":
        boundary++;
        partial.push(check.id);
        break;
    }
  }
  const ok = failed === 0 && executed > 0;
  const verdictLine = !ok
    ? "GATE: FAIL"
    : partial.length > 0
      ? `GATE: PASS (partial: ${partial.join(", ")})`
      : "GATE: PASS";
  return {
    ok,
    exitCode: ok ? 0 : 1,
    executed,
    passed,
    failed,
    skipped,
    boundary,
    partial,
    checks,
    verdictLine,
  };
}

export function formatJsonReport(verdict: RunnerVerdict): GateJsonReport {
  return {
    schema_version: 1,
    ok: verdict.ok,
    partial: verdict.partial,
    checks: verdict.checks.map(({ id, status, detail, ms }) => ({ id, status, detail, ms })),
  };
}

export function formatGateList(
  allGates: readonly Gate[],
  groups: Record<string, readonly Gate[]>,
  selectedGroup?: string,
  asJson = false,
): string {
  const gateList = selectedGroup
    ? allGates.filter((gate) => groups[selectedGroup]!.includes(gate))
    : allGates;
  if (asJson) {
    const groupMap: Record<string, string[]> = {};
    for (const [name, members] of Object.entries(groups)) {
      if (selectedGroup && name !== selectedGroup) continue;
      groupMap[name] = members.map((gate) => gate.id);
    }
    return `${JSON.stringify({
      schema_version: 1,
      groups: groupMap,
      checks: gateList.map((gate) => ({
        id: gate.id,
        title: gate.title,
        optional: gate.optional === true,
        groups: Object.keys(groups).filter((name) => groups[name]!.includes(gate)),
      })),
    }, null, 2)}\n`;
  }
  const lines: string[] = [];
  lines.push("Groups:");
  for (const [name, members] of Object.entries(groups)) {
    if (selectedGroup && name !== selectedGroup) continue;
    lines.push(`  ${name} (${members.length}): ${members.map((gate) => gate.id).join(", ")}`);
  }
  lines.push("");
  lines.push("Checks:");
  for (const gate of gateList) {
    const groupNames = Object.keys(groups).filter((name) => groups[name]!.includes(gate));
    const opt = gate.optional === true ? " [optional]" : "";
    lines.push(`  ${gate.id}${opt} — ${gate.title} (${groupNames.join(", ")})`);
  }
  return `${lines.join("\n")}\n`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export async function executeGates(
  selected: readonly Gate[],
  ctx: GateContext,
  options: { json: boolean; writeStdout?: (text: string) => void },
): Promise<RunnerVerdict> {
  const write = options.writeStdout ?? ((text: string) => { process.stdout.write(text); });
  const recorded: RecordedGateCheck[] = [];
  for (const gate of selected) {
    if (!options.json) write(`\n== ${gate.title}\n`);
    const started = performance.now();
    let raw: GateResult;
    try {
      raw = await gate.run(ctx);
    } catch (error) {
      raw = { status: "fail", failures: [error instanceof Error ? error.message : String(error)] };
    }
    const ms = performance.now() - started;
    const check = normalizeGateResult(gate, raw, ms);
    recorded.push(check);
    if (!options.json) {
      const took = ` [${seconds(ms)}]`;
      const detail = check.detail ? ` (${check.detail})` : "";
      write(`${check.status.padEnd(5)} ${gate.title}${detail}${took}\n`);
      if (check.status === "FAIL") {
        const limit = 200;
        for (const line of check.failures.slice(0, limit)) {
          write(`  ${line}\n`);
        }
        if (check.failures.length > limit) {
          write(`  ... ${check.failures.length - limit} more line(s)\n`);
        }
      }
    }
  }
  const verdict = evaluateVerdict(recorded);
  if (options.json) {
    write(`${JSON.stringify(formatJsonReport(verdict), null, 2)}\n`);
  } else {
    write("\nTiming (slowest first):\n");
    for (const check of [...recorded].sort((a, b) => b.ms - a.ms)) {
      write(`${seconds(check.ms).padStart(9)}  ${check.id}\n`);
    }
    const boundaryNote = verdict.boundary > 0 ? `, ${verdict.boundary} boundary` : "";
    write(`\n${verdict.passed} passed, ${verdict.failed} failed, ${verdict.skipped} skipped${boundaryNote}\n`);
    if (verdict.executed === 0) {
      write("  no gates executed; refusing vacuous pass\n");
    }
    write(`${verdict.verdictLine}\n`);
  }
  return verdict;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const root = canonicalPath(path.resolve(import.meta.dir, ".."));
  const parsed = parseGateArgs(argv, gateGroups);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const { group, list, json } = parsed.value;
  if (list) {
    process.stdout.write(formatGateList(gates, gateGroups, group, json));
    return 0;
  }

  // Every run first proves that the groups and the workflow matrix still cover every gate exactly
  // once on every runner, so a local full gate catches a gate that CI would drop.
  const workflow = workflowGroups(resolve(root, ".github/workflows/gate.yml"));
  const problems = [
    ...(typeof workflow === "string" ? [workflow] : groupProblems(gates, gateGroups, workflow)),
    ...unpinnedWorkflowActions(resolve(root, ".github/workflows")),
  ];
  if (problems.length > 0) {
    process.stderr.write("gate groups do not cover every gate exactly once in CI:\n");
    for (const problem of problems) process.stderr.write(`  ${problem}\n`);
    return 2;
  }

  const members = group ? gateGroups[group] : undefined;
  const selected = members ? gates.filter((gate) => members.includes(gate)) : gates;
  if (members && !json) {
    process.stdout.write(`group ${group}: ${selected.length} of ${gates.length} gates\n`);
  }

  const verdict = await executeGates(selected, context(root), { json });
  return verdict.exitCode;
}

if (import.meta.main) {
  process.exit(await main());
}
