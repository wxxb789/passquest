import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  evaluateVerdict,
  executeGates,
  formatGateList,
  normalizeGateResult,
  parseGateArgs,
} from "../gate.ts";
import type { GateJsonReport } from "../gate.ts";
import { gateGroups, gates } from "../gates/index.ts";
import { unpinnedWorkflowActions } from "../lib/gate-groups.ts";
import { boundary, pass, skip } from "../lib/types.ts";
import type { Gate } from "../lib/types.ts";
import {
  buildBatchCommandLine,
  canonicalPath,
  executable,
  isWindowsBatchFile,
  quoteBatchArg,
  run,
} from "../lib/process.ts";
import { context } from "../lib/repo.ts";
import {
  GITLEAKS_ASSETS,
  GITLEAKS_VERSION,
  installGitleaks,
  resolveAssetKey,
  selectAsset,
  verifySha256,
} from "../../.github/scripts/install-gitleaks.ts";

const REPO_ROOT = canonicalPath(path.resolve(import.meta.dir, "..", ".."));
const GATE_SCRIPT = path.join(REPO_ROOT, ".harness", "gate.ts");

describe("gate runner CLI & verdict contract (§3/§5/§6)", () => {
  test("parseGateArgs accepts --list, --json, --group, and rejects bad invocations", () => {
    expect(parseGateArgs([], gateGroups)).toEqual({ ok: true, value: { group: undefined, list: false, json: false } });
    expect(parseGateArgs(["--list"], gateGroups)).toEqual({ ok: true, value: { group: undefined, list: true, json: false } });
    expect(parseGateArgs(["--list", "--json"], gateGroups)).toEqual({ ok: true, value: { group: undefined, list: true, json: true } });
    expect(parseGateArgs(["--group", "core", "--json"], gateGroups)).toEqual({
      ok: true,
      value: { group: "core", list: false, json: true },
    });
    expect(parseGateArgs(["--group=core"], gateGroups)).toEqual({
      ok: true,
      value: { group: "core", list: false, json: false },
    });

    const badGroup = parseGateArgs(["--group", "nonexistent"], gateGroups);
    expect(badGroup.ok).toBe(false);
    const extraArg = parseGateArgs(["unexpected"], gateGroups);
    expect(extraArg.ok).toBe(false);
    const missingVal = parseGateArgs(["--group"], gateGroups);
    expect(missingVal.ok).toBe(false);
  });

  test("required gate returning SKIP or BOUNDARY is rewritten to FAIL", () => {
    const reqGate: Gate = { id: "req", title: "required check", run: async () => skip("missing tool") };
    const skipNorm = normalizeGateResult(reqGate, skip("missing tool"), 12);
    expect(skipNorm.status).toBe("FAIL");
    expect(skipNorm.failures[0]).toContain("required gate req returned SKIP");

    const boundNorm = normalizeGateResult(reqGate, boundary("linux only"), 5);
    expect(boundNorm.status).toBe("FAIL");
    expect(boundNorm.failures[0]).toContain("required gate req returned BOUNDARY");
  });

  test("optional gate returning SKIP/BOUNDARY emits partial pass only when >=1 check executed", () => {
    const okGate: Gate = { id: "a", title: "A", run: async () => pass("ok") };
    const optSkip: Gate = { id: "b", title: "B", optional: true, run: async () => skip("not installed") };
    const optBound: Gate = { id: "c", title: "C", optional: true, run: async () => boundary("macOS only") };

    const partial = evaluateVerdict([
      normalizeGateResult(okGate, pass("ok"), 10),
      normalizeGateResult(optSkip, skip("not installed"), 1),
      normalizeGateResult(optBound, boundary("macOS only"), 1),
    ]);
    expect(partial.ok).toBe(true);
    expect(partial.exitCode).toBe(0);
    expect(partial.partial).toEqual(["b", "c"]);
    expect(partial.verdictLine).toBe("GATE: PASS (partial: b, c)");

    // Zero executed gates (all optional skips/boundaries or empty list) MUST fail closed.
    const allSkipped = evaluateVerdict([
      normalizeGateResult(optSkip, skip("not installed"), 1),
      normalizeGateResult(optBound, boundary("macOS only"), 1),
    ]);
    expect(allSkipped.ok).toBe(false);
    expect(allSkipped.exitCode).toBe(1);
    expect(allSkipped.executed).toBe(0);
    expect(allSkipped.verdictLine).toBe("GATE: FAIL");

    const empty = evaluateVerdict([]);
    expect(empty.ok).toBe(false);
    expect(empty.exitCode).toBe(1);
    expect(empty.verdictLine).toBe("GATE: FAIL");
  });

  test("executeGates produces schema_version 1 JSON and slowest-first human timing", async () => {
    const g1: Gate = { id: "alpha", title: "Alpha", run: async () => pass("ok") };
    const g2: Gate = { id: "beta", title: "Beta", optional: true, run: async () => boundary("disclosed limit") };
    const ctx = context(REPO_ROOT, []);

    let jsonOut = "";
    const v1 = await executeGates([g1, g2], ctx, { json: true, writeStdout: (s) => { jsonOut += s; } });
    expect(v1.exitCode).toBe(0);
    const report = JSON.parse(jsonOut) as GateJsonReport;
    expect(report.schema_version).toBe(1);
    expect(report.ok).toBe(true);
    expect(report.partial).toEqual(["beta"]);
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([["alpha", "PASS"], ["beta", "BOUNDARY"]]);

    let humanOut = "";
    await executeGates([g1, g2], ctx, { json: false, writeStdout: (s) => { humanOut += s; } });
    expect(humanOut).toContain("Timing (slowest first):");
    expect(humanOut).toContain("GATE: PASS (partial: beta)");
  });

  test("formatGateList includes groups and checks in both text and JSON", () => {
    const text = formatGateList(gates, gateGroups);
    expect(text).toContain("core");
    expect(text).toContain("eol");
    expect(text).toContain("lockfile-hygiene");
    expect(text).toContain("gitleaks");

    const parsed = JSON.parse(formatGateList(gates, gateGroups, undefined, true)) as {
      schema_version: number;
      groups: Record<string, string[]>;
      checks: Array<{ id: string }>;
    };
    expect(parsed.schema_version).toBe(1);
    expect(parsed.checks.length).toBe(gates.length);
  });

  test(
    "CLI invocation from $TEMP works for --list, --list --json, and exits 2 on stderr for bad args",
    async () => {
    const listRes = await run(process.execPath, ["run", GATE_SCRIPT, "--list"], { cwd: tmpdir() });
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain("Groups:");
    expect(listRes.stdout).toContain("Checks:");

    const jsonRes = await run(process.execPath, ["run", GATE_SCRIPT, "--list", "--json"], { cwd: tmpdir() });
    expect(jsonRes.code).toBe(0);
    const doc = JSON.parse(jsonRes.stdout) as { schema_version: number; checks: unknown[] };
    expect(doc.schema_version).toBe(1);
    expect(doc.checks.length).toBe(gates.length);

    const badRes = await run(process.execPath, ["run", GATE_SCRIPT, "--group", "unknown-group"], { cwd: tmpdir() });
    expect(badRes.code).toBe(2);
    expect(badRes.stdout).toBe("");
    expect(badRes.stderr).toContain('unknown gate group "unknown-group"');
    },
    { timeout: 30_000 },
  );

  test("unpinnedWorkflowActions fails explicitly on missing dir, empty dir, malformed YAML, and unpinned action", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "passquest-wf-check-"));
    try {
      expect(unpinnedWorkflowActions(path.join(dir, "missing"))[0]).toContain("does not exist");
      expect(unpinnedWorkflowActions(dir)[0]).toContain("contains no .yml/.yaml files");

      writeFileSync(path.join(dir, "broken.yml"), "jobs:\n  a: [unclosed\n");
      expect(unpinnedWorkflowActions(dir).some((p) => p.includes("broken.yml") && p.includes("invalid YAML"))).toBe(true);
      rmSync(path.join(dir, "broken.yml"));

      writeFileSync(path.join(dir, "unpinned.yml"), "jobs:\n  test:\n    steps:\n      - uses: actions/checkout@v4\n");
      expect(unpinnedWorkflowActions(dir).some((p) => p.includes("unpinned action actions/checkout@v4"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("process runner Windows §10 contract", () => {
  test(
    "timeoutMs kills hung child and sets timedOut without hanging on inherited stdio",
    async () => {
    // Real subprocess timeout integration test: verifies OS taskkill/tree-kill against an actual hung child.
    const started = performance.now();
    const res = await run(
      process.execPath,
      ["-e", "setTimeout(() => console.log('too late'), 30_000);"],
      { timeoutMs: 300 },
    );
    const elapsed = performance.now() - started;
    expect(res.timedOut).toBe(true);
    expect(res.code).not.toBe(0);
    expect(elapsed).toBeLessThan(8_000);
    },
    { timeout: 30_000 },
    );

  test("Windows batch quoting wraps spaced paths and ,;= args and rejects metacharacters", () => {
    expect(isWindowsBatchFile("C:\\Tools\\foo.cmd", "win32")).toBe(true);
    expect(isWindowsBatchFile("C:\\Tools\\foo.BAT", "win32")).toBe(true);
    expect(isWindowsBatchFile("/usr/bin/foo.cmd", "linux")).toBe(false);

    expect(quoteBatchArg("plain")).toBe("plain");
    expect(quoteBatchArg("")).toBe('""');
    expect(quoteBatchArg("a b")).toBe('"a b"');
    expect(quoteBatchArg("k=v")).toBe('"k=v"');
    expect(quoteBatchArg("a,b;c")).toBe('"a,b;c"');

    expect(buildBatchCommandLine("C:\\My Tools\\probe.cmd", ["a,b", "k=v", ""])).toBe(
      '""C:\\My Tools\\probe.cmd" "a,b" "k=v" """',
    );

    for (const bad of ["a&calc", "a|b", "a>b", "a<b", "a^b", "%PATH%", "!VAR!", 'a"b', "a(b)", "a\nb"]) {
      expect(() => quoteBatchArg(bad)).toThrow(/unsafe batch metacharacter/);
      expect(() => buildBatchCommandLine(`C:\\dir\\${bad}.cmd`, [])).toThrow(/unsafe batch metacharacter/);
    }
  });

  test(
    "executable() resolves tools via Bun.which and handles .cmd shims on Windows",
    async () => {
    const git = executable("git");
    expect(git.length).toBeGreaterThan(0);
    const check = await run(git, ["--version"]);
    expect(check.code).toBe(0);
    expect(check.stdout.toLowerCase()).toContain("git version");

    if (process.platform === "win32") {
      const dir = mkdtempSync(path.join(tmpdir(), "passquest cmd shim "));
      try {
        const shim = path.join(dir, "pq probe.cmd");
        writeFileSync(shim, "@echo off\r\necho 1=[%~1] 2=[%~2] 3=[%~3] 4=[%~4]\r\n");
        const shimRes = await run(shim, ["a,b", "k=v", "x;y", "hello world"]);
        expect(shimRes.code).toBe(0);
        expect(shimRes.stdout.trim()).toBe("1=[a,b] 2=[k=v] 3=[x;y] 4=[hello world]");

        const pathShim = path.join(dir, "pq-probe.cmd");
        writeFileSync(pathShim, "@echo off\r\necho shim-ok %~1\r\n");
        const viaPath = await run("pq-probe", ["k=v"], {
          env: { PATH: `${dir};${process.env.PATH ?? ""}` },
        });
        expect(viaPath.code).toBe(0);
        expect(viaPath.stdout.trim()).toBe("shim-ok k=v");

        const rejected = await run(pathShim, ["bad&calc"]);
        expect(rejected.code).toBe(126);
        expect(rejected.stderr).toContain("unsafe batch metacharacter");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    },
    { timeout: 30_000 },
  );
});

describe("CI gitleaks installer (.github/scripts/install-gitleaks.ts)", () => {
  test("resolves supported runner keys and rejects unknown runners and bad SHA-256", () => {
    expect(resolveAssetKey("Windows", "X64")).toBe("Windows-X64");
    expect(resolveAssetKey(undefined, undefined, "win32", "x64")).toBe("Windows-X64");
    expect(resolveAssetKey(undefined, undefined, "darwin", "arm64")).toBe("macOS-ARM64");
    expect(resolveAssetKey(undefined, undefined, "linux", "x64")).toBe("Linux-X64");

    expect(selectAsset("Windows-X64").archiveKind).toBe("zip");
    expect(selectAsset("Linux-X64").archiveKind).toBe("tar.gz");
    expect(() => selectAsset("FreeBSD-X64")).toThrow(/unsupported runner/);

    expect(() => verifySha256(new TextEncoder().encode("tampered"), GITLEAKS_ASSETS["Linux-X64"]!.sha256, "test")).toThrow(
      /SHA-256 mismatch/,
    );
  });

  test("installGitleaks verifies SHA-256, extracts without ENOENT pre-probe, and updates GITHUB_PATH", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "passquest-gitleaks-inst-"));
    try {
      const installDir = path.join(dir, "bin");
      const githubPath = path.join(dir, "github_path");
      const payload = new TextEncoder().encode("fake-archive-bytes");
      const expectedHash = new Bun.CryptoHasher("sha256").update(payload).digest("hex");
      // Confirm mismatch fails before extraction.
      await expect(
        installGitleaks({
          runnerOs: "Windows",
          runnerArch: "X64",
          installDir,
          githubPathFile: githubPath,
          fetchBytes: async () => payload,
          extract: () => {
            throw new Error("should not extract on SHA mismatch");
          },
        }),
      ).rejects.toThrow(/SHA-256 mismatch/);
      expect(existsSync(githubPath)).toBe(false);

      // Confirm existing binary with matching version is reused without downloading.
      mkdirSync(installDir, { recursive: true });
      const existingBin = path.join(installDir, "gitleaks.exe");
      writeFileSync(existingBin, "stub");
      const reused = await installGitleaks({
        runnerOs: "Windows",
        runnerArch: "X64",
        installDir,
        githubPathFile: githubPath,
        fetchBytes: async () => {
          throw new Error(`should not download when ${expectedHash} binary already installed`);
        },
        probeVersion: () => GITLEAKS_VERSION,
      });
      expect(reused.binaryPath).toBe(existingBin);
      expect(readFileSync(githubPath, "utf8").trim()).toBe(installDir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
