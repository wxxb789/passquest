import path from "node:path";

import { outputLines, run } from "../lib/process.ts";
import { fail, pass } from "../lib/types.ts";
import type { Gate } from "../lib/types.ts";

export {
  cookedEscapes,
  endpointPinProblem,
  gateGroupProblem,
  pageScriptEscapeProblem,
  processTreeProblem,
  uxCoverageProblem,
} from "./self-test/runner.ts";

/**
 * Delegates the harness self-test suite to `bun test ./.harness/tests`,
 * running unit, runner-contract, and must-fail/must-pass gate fixtures through
 * Bun's native parallel test runner.
 */
const TESTS_DIR = path.resolve(import.meta.dir, "..", "tests");

export const selfTest: Gate = {
  id: "harness-self-test",
  title: "harness self-test",
  async run(ctx) {
    // Cap concurrency to 4 so parallel Go builds/tests never thrash CI runners.
    const result = await run(process.execPath, ["test", "--max-concurrency", "4", TESTS_DIR], {
      cwd: ctx.root,
      timeoutMs: 1_200_000,
    });
    if (result.timedOut) {
      return fail(["bun test timed out after 20m", ...outputLines(result).slice(-40)]);
    }
    const lines = outputLines(result);
    const summaryLine = [...lines].reverse().find((line) => /\d+ pass/.test(line));
    if (result.code !== 0) {
      return fail(lines.length > 0 ? lines : [`bun test exited ${result.code}`]);
    }
    if (!summaryLine || /^0 pass\b/.test(summaryLine.trim())) {
      return fail(["bun test ran 0 tests (refusing vacuous pass)", ...lines.slice(-20)]);
    }
    return pass(summaryLine.trim());
  },
};
