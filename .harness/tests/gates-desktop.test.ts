import { describe, expect, test } from "bun:test";

import { desktopSmokeCases } from "../gates/self-test/desktop-smoke.cases.ts";
import { desktopUxCases, desktopUxPassCases } from "../gates/self-test/desktop-ux.cases.ts";
import { packageSmokeCases, packageSmokePassCases } from "../gates/self-test/package-smoke.cases.ts";
import { runBrokenCase, runPassCase } from "../gates/self-test/runner.ts";

describe("desktop-smoke must-fail cases", () => {
  for (const testCase of desktopSmokeCases()) {
    test(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runBrokenCase(testCase)).toBeNull();
      },
      { timeout: 180_000 },
    );
  }
});

describe("desktop-ux must-fail and must-pass cases", () => {
  for (const testCase of desktopUxCases()) {
    test(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runBrokenCase(testCase)).toBeNull();
      },
      { timeout: 240_000 },
    );
  }
  for (const testCase of desktopUxPassCases()) {
    test(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runPassCase(testCase)).toBeNull();
      },
      { timeout: 240_000 },
    );
  }
});

describe("package-smoke must-fail and must-pass cases", () => {
  for (const testCase of packageSmokeCases()) {
    test(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runBrokenCase(testCase)).toBeNull();
      },
      { timeout: 180_000 },
    );
  }
  for (const testCase of packageSmokePassCases()) {
    test(
      `[${testCase.gate.id}] ${testCase.label}`,
      async () => {
        expect(await runPassCase(testCase)).toBeNull();
      },
      { timeout: 180_000 },
    );
  }
});
