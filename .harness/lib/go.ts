import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { canonicalPath, executable, run } from "./process.ts";
import type { RunResult } from "./process.ts";
import { resolve } from "./repo.ts";
import type { GateContext } from "./types.ts";

export function hasGoMod(ctx: GateContext): boolean {
  return existsSync(resolve(ctx.root, "go.mod"));
}

/** Runs `go` with the repository root as cwd. */
export function runGo(ctx: GateContext, args: string[]): Promise<RunResult> {
  return run(executable("go"), args, { cwd: ctx.root });
}

/**
 * The package patterns the Go gates cover: the module tree plus the harness
 * tools. The go command's `...` wildcard skips a dot-directory, so without the
 * second pattern `go vet`, `go build`, `go test` and the local-only package
 * graph would silently lose the two tools they feed.
 */
export function goPackagePatterns(ctx: GateContext): string[] {
  const tools = ".harness/tools";
  return existsSync(resolve(ctx.root, tools)) ? ["./...", `./${tools}/...`] : ["./..."];
}

const cachedBinaries = new Map<string, Promise<{ binary: string } | { failure: string }>>();

/**
 * Builds a Go package once per gate process and canonical root: every later caller with the same
 * `(root, pkg)` pair shares the compiled binary, while fixture roots build their own. The binary
 * lives in a temp dir cleaned up on process exit; no gate may delete it.
 * A failed build resolves to its output, so each gate keeps its own failure text.
 */
export function buildGoBinary(
  ctx: GateContext,
  pkg: string,
  binaryName: string,
): Promise<{ binary: string } | { failure: string }> {
  const root = canonicalPath(ctx.root);
  const key = `${root}\0${pkg}`;
  let build = cachedBinaries.get(key);
  if (!build) {
    build = (async () => {
      const dir = mkdtempSync(path.join(tmpdir(), `passquest-${binaryName}-`));
      process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
      const binary = path.join(dir, executable(binaryName));
      const result = await runGo(ctx, ["build", "-o", binary, pkg]);
      return result.code === 0 ? { binary } : { failure: `${result.stdout}${result.stderr}`.trim() };
    })();
    cachedBinaries.set(key, build);
  }
  return build;
}

/** Builds `./cmd/passquest` once per gate process and root. */
export function buildCLI(ctx: GateContext): Promise<{ binary: string } | { failure: string }> {
  return buildGoBinary(ctx, "./cmd/passquest", "passquest");
}

const HARNESS_REPO_ROOT = canonicalPath(path.resolve(import.meta.dir, "..", ".."));

/**
 * Builds a harness Go helper tool (`.harness/tools/<name>`) once per process
 * from the harness repository root so `portable-paths` and `local-only` never
 * recompile via `go run` on every gate or self-test invocation.
 */
export function buildHarnessTool(name: "pathtypo" | "urllits"): Promise<{ binary: string } | { failure: string }> {
  return buildGoBinary(
    { root: HARNESS_REPO_ROOT, workingTreeFiles: async () => [] },
    `./.harness/tools/${name}`,
    name,
  );
}
