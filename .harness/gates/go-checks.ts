import { goPackagePatterns, hasGoMod, runGo } from "../lib/go.ts";
import { executable, outputLines, run } from "../lib/process.ts";
import { fail, pass, skip } from "../lib/types.ts";
import type { Gate, GateContext } from "../lib/types.ts";

/**
 * Factory for Go toolchain gates that invoke `go <args>` against the module
 * root once `go.mod` exists.
 */
export function makeGoGate(
  id: string,
  title: string,
  args: readonly string[] | ((ctx: GateContext) => string[]),
  options: { failurePrefix?: string } = {},
): Gate {
  return {
    id,
    title,
    async run(ctx) {
      if (!hasGoMod(ctx)) return skip("no go.mod yet");
      const resolvedArgs = typeof args === "function" ? args(ctx) : [...args];
      const result = await runGo(ctx, resolvedArgs);
      if (result.code !== 0) {
        const lines = outputLines(result);
        return fail(options.failurePrefix ? [options.failurePrefix, ...lines] : lines);
      }
      return pass();
    },
  };
}

export const goBuild: Gate = makeGoGate("go-build", "go build", (ctx) => ["build", ...goPackagePatterns(ctx)]);
export const goVet: Gate = makeGoGate("go-vet", "go vet", (ctx) => ["vet", ...goPackagePatterns(ctx)]);
export const goTidy: Gate = makeGoGate("go-tidy", "go mod tidy", ["mod", "tidy", "-diff"], {
  failurePrefix: "go mod tidy -diff produced a diff:",
});

export const gofmt: Gate = {
  id: "gofmt",
  title: "gofmt",
  async run(ctx) {
    const files = (await ctx.workingTreeFiles()).filter((file) => file.endsWith(".go"));
    if (files.length === 0) return skip("no Go files yet");
    const result = await run(executable("gofmt"), ["-l", ...files], { cwd: ctx.root });
    if (result.code !== 0) return fail(outputLines(result));
    const unformatted = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (unformatted.length > 0) {
      return fail(["unformatted files:", ...unformatted]);
    }
    return pass(`${files.length} files`);
  },
};
