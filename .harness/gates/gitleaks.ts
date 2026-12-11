import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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

export const GITLEAKS_CONFIG_PATH = ".gitleaks.toml";

/**
 * Stages tracked + non-ignored working-tree files into a temporary directory
 * via hardlinks (falling back to copy across volumes) so gitleaks scans only
 * the repo's real working tree (never gitignored `.env`, `build/`, or
 * `node_modules/`) while preserving repo-relative paths for anchored
 * `.gitleaks.toml` allowlists.
 */
function stageWorkingTree(root: string, files: readonly string[], destDir: string): number {
  let staged = 0;
  for (const rel of files) {
    const src = resolve(root, rel);
    let stat;
    try {
      stat = lstatSync(src);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const dst = path.join(destDir, ...rel.split("/"));
    mkdirSync(path.dirname(dst), { recursive: true });
    try {
      linkSync(src, dst);
    } catch {
      copyFileSync(src, dst);
    }
    staged++;
  }
  return staged;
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
      const configPath = resolve(ctx.root, GITLEAKS_CONFIG_PATH);
      if (!existsSync(configPath)) {
        return fail([`${GITLEAKS_CONFIG_PATH} is missing (fail-closed: gitleaks requires a committed repo config)`]);
      }
      const files = await ctx.workingTreeFiles();
      const stageDir = mkdtempSync(path.join(tmpdir(), "passquest-gitleaks-"));
      try {
        const staged = stageWorkingTree(ctx.root, files, stageDir);
        if (staged === 0) {
          return fail(["gitleaks staged 0 working-tree files; refusing vacuous pass"]);
        }
        const args = [
          "dir",
          "--no-banner",
          "--redact",
          "--report-format",
          "json",
          "--report-path",
          "-",
          "--config",
          configPath,
          ".",
        ];
        const result = await run(binary, args, { cwd: stageDir, timeoutMs: 120_000 });
        if (result.timedOut) return fail(["gitleaks timed out after 120s"]);
        if (result.code === 0) return pass(`0 leaks found (${staged} files)`);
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
      } finally {
        rmSync(stageDir, { recursive: true, force: true });
      }
    },
  };
}

export const gitleaks: Gate = makeGitleaksGate();
