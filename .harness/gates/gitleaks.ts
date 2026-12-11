import { existsSync } from "node:fs";

import { outputLines, run } from "../lib/process.ts";
import { resolve } from "../lib/repo.ts";
import { fail, pass, skip } from "../lib/types.ts";
import type { Gate } from "../lib/types.ts";

interface GitleaksFinding {
  File?: string;
  StartLine?: number;
  RuleID?: string;
  Description?: string;
}

/** Formats redacted gitleaks JSON findings as `file:line: rule (description)`, never printing secret values. */
export function parseGitleaksFindings(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "null" || trimmed === "[]") return [];
  const parsed = JSON.parse(trimmed) as unknown;
  if (!Array.isArray(parsed)) return ["gitleaks output was not a JSON array"];
  return parsed.map((item) => {
    const row = (item ?? {}) as GitleaksFinding;
    const file = row.File ?? "<unknown>";
    const line = typeof row.StartLine === "number" ? row.StartLine : 0;
    const rule = row.RuleID ?? "secret";
    const desc = row.Description ? ` (${row.Description})` : "";
    return `${file}:${line}: gitleaks ${rule}${desc}`;
  });
}

export function makeGitleaksGate(options: {
  which?: () => string | null;
  isCI?: () => boolean;
} = {}): Gate {
  const findBinary = options.which ?? (() => Bun.which("gitleaks"));
  const checkCI = options.isCI ?? (() => process.env.CI === "true" || process.env.CI === "1");
  return {
    id: "gitleaks",
    title: "gitleaks secret scan",
    optional: true,
    async run(ctx) {
      const binary = findBinary();
      if (!binary) {
        const reason = "gitleaks is not installed on PATH";
        return checkCI() ? fail([`${reason} (required when CI=true)`]) : skip(reason);
      }
      const args = [
        "dir",
        "--no-banner",
        "--redact",
        "--report-format",
        "json",
        "--report-path",
        "-",
      ];
      const configPath = resolve(ctx.root, ".gitleaks.toml");
      if (existsSync(configPath)) {
        args.push("--config", configPath);
      }
      args.push(ctx.root);
      const result = await run(binary, args, { cwd: ctx.root, timeoutMs: 120_000 });
      if (result.timedOut) return fail(["gitleaks timed out after 120s"]);
      if (result.code === 0) return pass("0 leaks found");
      if (result.code === 1) {
        try {
          const findings = parseGitleaksFindings(result.stdout);
          if (findings.length > 0) return fail(findings);
        } catch {
          // Fall through to raw redacted error output if JSON parsing failed.
        }
        return fail(["gitleaks reported secret findings:", ...outputLines({ ...result, stdout: "" })]);
      }
      return fail([`gitleaks failed (exit ${result.code}):`, ...outputLines(result)]);
    },
  };
}

export const gitleaks: Gate = makeGitleaksGate();
