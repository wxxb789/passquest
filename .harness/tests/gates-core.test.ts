import { describe, expect, test } from "bun:test";
import path from "node:path";

import { gates } from "../gates/index.ts";
import { baselineCases } from "../gates/self-test/baseline.cases.ts";
import { docsLinksCases, docsLinksPassCases } from "../gates/self-test/docs-links.cases.ts";
import { frontendBaselineCases } from "../gates/self-test/frontend-baseline.cases.ts";
import { goAndSmokeCases, goAndSmokePassCases } from "../gates/self-test/go-and-smoke.cases.ts";
import { goTestCases } from "../gates/self-test/go-test.cases.ts";
import { goldenContractCases, goldenContractPassCases } from "../gates/self-test/golden-contract.cases.ts";
import { installGuideCases, installGuidePassCases } from "../gates/self-test/install-guide.cases.ts";
import { localOnlyCases, localOnlyPassCases } from "../gates/self-test/local-only.cases.ts";
import { noteSmokeCases } from "../gates/self-test/note-smoke.cases.ts";
import { portablePathsCases } from "../gates/self-test/portable-paths.cases.ts";
import { providerSmokeCases } from "../gates/self-test/provider-smoke.cases.ts";
import { runBrokenCase, runPassCase } from "../gates/self-test/runner.ts";
import { secretsCases, secretsPassCases } from "../gates/self-test/secrets.cases.ts";
import { tutorSmokeCases } from "../gates/self-test/tutor-smoke.cases.ts";
import { typecheckCases } from "../gates/self-test/typecheck.cases.ts";
import { agentSmokeCases, plainBundleFaultProblem } from "../gates/self-test/agent-smoke.cases.ts";
import { desktopSmokeCases } from "../gates/self-test/desktop-smoke.cases.ts";
import { desktopUxCases, desktopUxPassCases } from "../gates/self-test/desktop-ux.cases.ts";
import { packageSmokeCases, packageSmokePassCases } from "../gates/self-test/package-smoke.cases.ts";
import { selfTest } from "../gates/self-test.ts";
import { canonicalPath } from "../lib/process.ts";
import { context } from "../lib/repo.ts";

const REPO_ROOT = canonicalPath(path.resolve(import.meta.dir, "..", ".."));

const coreBroken = [
  ...typecheckCases(),
  ...goAndSmokeCases(),
  ...docsLinksCases(),
  ...installGuideCases(),
  ...secretsCases(),
  ...localOnlyCases(),
  ...portablePathsCases(),
  ...frontendBaselineCases(),
  ...baselineCases(),
  ...goTestCases(),
  ...tutorSmokeCases(),
  ...noteSmokeCases(),
  ...providerSmokeCases(),
  ...goldenContractCases(),
];

const corePass = [
  ...goAndSmokePassCases(),
  ...goldenContractPassCases(),
  ...localOnlyPassCases(),
  ...installGuidePassCases(),
  ...secretsPassCases(),
  ...docsLinksPassCases(),
];

describe("gate coverage registry", () => {
  test("every gate except harness-self-test has at least one self-test case", () => {
    const allCases = [
      ...coreBroken,
      ...corePass,
      ...agentSmokeCases(),
      ...desktopSmokeCases(),
      ...desktopUxCases(),
      ...desktopUxPassCases(),
      ...packageSmokeCases(),
      ...packageSmokePassCases(),
    ];
    const covered = new Set(allCases.map((c) => c.gate.id));
    const missing = gates
      .filter((gate) => gate.id !== selfTest.id)
      .filter((gate) => !covered.has(gate.id))
      .map((gate) => gate.id);
    expect(missing).toEqual([]);
  });
});

describe("core gate must-fail cases", () => {
  for (const testCase of coreBroken) {
    test.concurrent(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runBrokenCase(testCase)).toBeNull();
      },
      { timeout: 120_000 },
    );
  }
});

describe("core gate must-pass cases", () => {
  for (const testCase of corePass) {
    test.concurrent(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runPassCase(testCase)).toBeNull();
      },
      { timeout: 120_000 },
    );
  }
});

describe("agent-smoke self-test cases (serialized for env isolation)", () => {
  test(
    "the plain bundle faults in the durable matrix",
    async () => {
      expect(await plainBundleFaultProblem(context(REPO_ROOT))).toBeNull();
    },
    { timeout: 300_000 },
  );
  for (const testCase of agentSmokeCases()) {
    test(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runBrokenCase(testCase)).toBeNull();
      },
      { timeout: 300_000 },
    );
  }
});
