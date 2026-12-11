import { describe, expect, test } from "bun:test";
import path from "node:path";

import { gateGroups, gates } from "../gates/index.ts";
import { frontendBaselineUnitProblem } from "../gates/self-test/frontend-baseline.cases.ts";
import {
  bundleEntryProblem,
  bundleLockProblem,
  bundlePackagesProblem,
  inlinedSetProblem,
  licenceNamesProblem,
  noticesAssemblyProblem,
  noticesContentsProblem,
  noticeSourceProblem,
  packageNamingProblem,
  stagingRefusalsProblem,
  upgradeComparisonProblem,
} from "../gates/self-test/package-smoke.cases.ts";
import {
  endpointPinProblem,
  gateGroupProblem,
  pageScriptEscapeProblem,
  processTreeProblem,
  uxCoverageProblem,
  workingTreeDiscoveryProblem,
} from "../gates/self-test/runner.ts";
import { canonicalPath } from "../lib/process.ts";

const REPO_ROOT = canonicalPath(path.resolve(import.meta.dir, "..", ".."));

describe("harness unit invariants", () => {
  test.concurrent(
    "working-tree discovery",
    async () => {
      expect(await workingTreeDiscoveryProblem()).toBeNull();
    },
    { timeout: 30_000 },
  );

  test.concurrent("process tree matching and ps parsing", () => {
    expect(processTreeProblem()).toBeNull();
  });

  test.concurrent("page script template escapes", () => {
    expect(pageScriptEscapeProblem()).toBeNull();
  });

  test.concurrent("local-only endpoint pin", () => {
    expect(endpointPinProblem()).toBeNull();
  });

  test.concurrent("desktop-ux coverage matrix", () => {
    expect(uxCoverageProblem()).toBeNull();
  });

  test.concurrent(
    "frontend-baseline unit & bundler scan",
    async () => {
      expect(await frontendBaselineUnitProblem()).toBeNull();
    },
    { timeout: 30_000 },
  );

  test.concurrent("package naming", () => {
    expect(packageNamingProblem()).toBeNull();
  });

  test.concurrent(
    "staging refusals",
    async () => {
      expect(await stagingRefusalsProblem()).toBeNull();
    },
    { timeout: 30_000 },
  );

  test.concurrent("bundle entry generation", async () => {
    expect(await bundleEntryProblem()).toBeNull();
  });

  test.concurrent("bundle lock parity", async () => {
    expect(await bundleLockProblem()).toBeNull();
  });

  test.concurrent("bundle package extraction", async () => {
    expect(await bundlePackagesProblem()).toBeNull();
  });

  test.concurrent("inlined package set", async () => {
    expect(await inlinedSetProblem()).toBeNull();
  });

  test.concurrent("licence file name recognition", async () => {
    expect(await licenceNamesProblem()).toBeNull();
  });

  test.concurrent("third-party notices assembly", async () => {
    expect(await noticesAssemblyProblem()).toBeNull();
  });

  test.concurrent("third-party notices contents", async () => {
    expect(await noticesContentsProblem()).toBeNull();
  });

  test.concurrent("notice source verification", async () => {
    expect(await noticeSourceProblem()).toBeNull();
  });

  test.concurrent("upgrade DB comparison", async () => {
    expect(await upgradeComparisonProblem()).toBeNull();
  });

  test.concurrent("CI gate-group parity and workflow SHA pinning", () => {
    expect(gateGroupProblem(gates, gateGroups, REPO_ROOT)).toBeNull();
  });
});
