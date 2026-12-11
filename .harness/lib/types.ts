export type GateStatus = "pass" | "fail" | "skip" | "boundary";

export interface GateContext {
  root: string;
  workingTreeFiles: () => Promise<string[]>;
}

export interface GateResult {
  status: GateStatus;
  detail?: string;
  failures?: string[];
  skipReason?: string;
}

export interface Gate {
  id: string;
  title: string;
  /** Optional gates may legally return `skip` or `boundary` without failing the run. Default: false (required). */
  optional?: boolean;
  run: (ctx: GateContext) => Promise<GateResult>;
}

export function pass(detail?: string): GateResult {
  return { status: "pass", detail };
}

export function fail(failures: string[], detail?: string): GateResult {
  return { status: "fail", failures, detail };
}

export function skip(reason: string): GateResult {
  return { status: "skip", skipReason: reason };
}

export function boundary(reason: string): GateResult {
  return { status: "boundary", skipReason: reason };
}
