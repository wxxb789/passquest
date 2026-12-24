import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Gate } from "./types.ts";

export const ciRunners = ["ubuntu-latest", "windows-latest"] as const;
const releaseRunners = ["ubuntu-latest", "macos-latest", "windows-latest"] as const;
const runnerMatrix = `\${{ inputs.run-macos && fromJSON('${JSON.stringify(releaseRunners)}') || fromJSON('${JSON.stringify(ciRunners)}') }}`;

type GateWorkflow = {
  on?: { workflow_call?: { inputs?: { "run-macos"?: { type?: unknown; default?: unknown } } } };
  jobs?: { gate?: GateJob };
};

type GateJob = {
  env?: Record<string, unknown>;
  strategy?: { matrix?: Record<string, unknown> };
  steps?: { run?: unknown }[];
};

/**
 * The matrix `group` list of the `gate` job in the CI workflow, or a reason it cannot stand for every
 * group on every runner: the matrix must be exactly `os` × `group` (an `include` or `exclude` would
 * add or drop a cell unseen), select the release runners only on reusable calls, and every step that
 * runs the gate must pass the cell's group through `GATE_GROUP`.
 */
export function workflowGroups(workflowPath: string): string[] | string {
  let document: unknown;
  try {
    document = Bun.YAML.parse(readFileSync(workflowPath, "utf8"));
  } catch (error) {
    return `cannot read ${workflowPath}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const workflow = document as GateWorkflow | null;
  const job = workflow?.jobs?.gate;
  const matrix = job?.strategy?.matrix;
  const group = matrix?.group;
  if (!Array.isArray(group) || !group.every((name) => typeof name === "string")) {
    return `${workflowPath} has no jobs.gate.strategy.matrix.group list of names`;
  }
  const keys = Object.keys(matrix!).sort();
  if (keys.join(",") !== "group,os") {
    return `${workflowPath} jobs.gate.strategy.matrix must hold exactly os and group; it holds ${keys.join(", ")}`;
  }
  const runMacOs = workflow?.on?.workflow_call?.inputs?.["run-macos"];
  if (matrix!.os !== runnerMatrix || runMacOs?.type !== "boolean" || runMacOs.default !== true) {
    return `${workflowPath} must use CI runners ${ciRunners.join(", ")} and release runners ${releaseRunners.join(", ")} via the workflow_call run-macos input defaulting to true`;
  }
  if (job?.env?.GATE_GROUP !== "${{ matrix.group }}") {
    return `${workflowPath} jobs.gate.env.GATE_GROUP must be \${{ matrix.group }}`;
  }
  const gateRuns = (job.steps ?? []).map((step) => step.run).filter((run) => typeof run === "string" && run.includes("bun run gate"));
  if (gateRuns.length === 0 || gateRuns.some((run) => !(run as string).includes('bun run gate --group "$GATE_GROUP"'))) {
    return `${workflowPath} jobs.gate must run the gate only as bun run gate --group "$GATE_GROUP"`;
  }
  return group;
}

const SHA_PIN = /@[0-9a-f]{40}$/;

/**
 * Verifies every third-party `uses:` across `.github/workflows/*.yml` is pinned
 * to a 40-character commit SHA (local `./` reusable workflows are exempt), and
 * fails explicitly when the workflow directory is missing, empty, unreadable,
 * or contains malformed YAML.
 */
export function unpinnedWorkflowActions(workflowDir: string): string[] {
  if (!existsSync(workflowDir)) {
    return [`workflow directory ${workflowDir} does not exist`];
  }
  let files: string[];
  try {
    files = [...new Bun.Glob("*.{yml,yaml}").scanSync({ cwd: workflowDir })].sort();
  } catch (error) {
    return [`cannot scan ${workflowDir}: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (files.length === 0) {
    return [`workflow directory ${workflowDir} contains no .yml/.yaml files`];
  }
  const problems: string[] = [];
  for (const file of files) {
    let doc: { jobs?: Record<string, { uses?: unknown; steps?: Array<{ uses?: unknown }> }> } | null;
    try {
      doc = Bun.YAML.parse(readFileSync(path.join(workflowDir, file), "utf8")) as {
        jobs?: Record<string, { uses?: unknown; steps?: Array<{ uses?: unknown }> }>;
      } | null;
    } catch (error) {
      problems.push(`.github/workflows/${file}: invalid YAML: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (!doc || typeof doc !== "object") {
      problems.push(`.github/workflows/${file}: workflow YAML must parse to a mapping`);
      continue;
    }
    for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
      const refs: Array<{ label: string; ref: unknown }> = [
        { label: `jobs.${jobName}.uses`, ref: job?.uses },
        ...(job?.steps ?? []).map((step, i) => ({ label: `jobs.${jobName}.steps[${i}].uses`, ref: step?.uses })),
      ];
      for (const { label, ref } of refs) {
        if (typeof ref !== "string" || ref.startsWith("./")) continue;
        if (!SHA_PIN.test(ref)) {
          problems.push(`.github/workflows/${file} ${label}: unpinned action ${ref}`);
        }
      }
    }
  }
  return problems;
}

/**
 * Why the declared groups cannot stand in for the full gate: a gate in no group or in two, a group
 * holding a gate the runner does not declare, or a workflow matrix that does not list exactly the
 * declared groups once each. An empty list means every gate runs in exactly one CI job.
 */
export function groupProblems(gates: readonly Gate[], groups: Record<string, readonly Gate[]>, workflow: string[]): string[] {
  const problems: string[] = [];
  for (const gate of gates) {
    const owners = Object.keys(groups).filter((name) => groups[name]!.includes(gate));
    if (owners.length !== 1) {
      problems.push(`gate ${gate.id} is in ${owners.length} groups (${owners.join(", ") || "none"}); it must be in exactly one`);
    }
  }
  for (const [name, members] of Object.entries(groups)) {
    for (const gate of members) {
      if (!gates.includes(gate)) problems.push(`group ${name} holds ${gate.id}, which is not in the gate list`);
    }
  }
  const declared = Object.keys(groups);
  for (const name of declared) {
    const count = workflow.filter((listed) => listed === name).length;
    if (count !== 1) problems.push(`the workflow matrix lists group ${name} ${count} times; it must list it once`);
  }
  for (const name of new Set(workflow)) {
    if (!declared.includes(name)) problems.push(`the workflow matrix lists group ${name}, which the runner does not declare`);
  }
  return problems;
}
