import { adaptiveSmoke } from "../adaptive-smoke.ts";
import { assessSmoke } from "../assess-smoke.ts";
import { eol } from "../eol.ts";
import { findSmoke } from "../find-smoke.ts";
import { gitleaks, makeGitleaksGate } from "../gitleaks.ts";
import { goBuild, goTidy, goVet, gofmt } from "../go-checks.ts";
import { importSmoke } from "../import-smoke.ts";
import { lockfileHygiene } from "../lockfile-hygiene.ts";
import { locGuard, MAX_SOURCE_LOC } from "../loc-guard.ts";
import { tacticSmoke } from "../tactic-smoke.ts";
import { executable, run } from "../../lib/process.ts";
import { GO_MOD } from "./fixture.ts";
import type { BrokenCase, PassCase } from "./fixture.ts";

const STUB_CLI_FILES: Record<string, string> = {
  "go.mod": GO_MOD,
  "cmd/passquest/main.go": 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("{}") }\n',
};

const MINIMAL_GITLEAKS_CONFIG = 'title = "Self-test gitleaks config"\n\n[extend]\nuseDefault = true\n';

// Constructed dynamically so static scanners do not flag this test file itself.
const SYNTHETIC_GH_TOKEN = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");

const HAS_GITLEAKS = Bun.which("gitleaks") !== null;

async function initGitAndCommit(root: string, files: string[]): Promise<string | null> {
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "selftest@example.com"],
    ["config", "user.name", "Self Test"],
    ["config", "core.autocrlf", "false"],
    ["add", ...files],
  ]) {
    const result = await run(executable("git"), args, { cwd: root });
    if (result.code !== 0) return `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`;
  }
  return null;
}

export function goAndSmokeCases(): BrokenCase[] {
  return [
    {
      gate: gofmt,
      label: "unformatted Go file",
      files: { "bad.go": "package bad\n\nfunc  F( ) { }\n" },
      tracked: ["bad.go"],
    },
    {
      gate: goVet,
      label: "vet printf diagnostic",
      files: {
        "go.mod": GO_MOD,
        "main.go": 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Printf("%d", "x") }\n',
      },
    },
    {
      gate: goBuild,
      label: "compile error",
      files: {
        "go.mod": GO_MOD,
        "main.go": "package main\n\nfunc main() { missing() }\n",
      },
    },
    {
      gate: goTidy,
      label: "stale module requirement",
      files: {
        "go.mod": 'module example.com/selftest\n\ngo 1.27.3\n\nrequire example.com/dep v0.0.0\n\nreplace example.com/dep => ./dep\n',
        "dep/go.mod": "module example.com/dep\n\ngo 1.27.3\n",
        "main.go": "package main\n\nfunc main() {}\n",
      },
    },
    {
      gate: eol,
      label: "index EOL: 0 tracked files fails closed",
      files: { "untracked.txt": "hello\n" },
      prepare: async (root) => {
        const init = await run(executable("git"), ["init", "-q"], { cwd: root });
        return init.code === 0 ? null : `git init failed: ${init.stderr || init.stdout}`;
      },
      postFail: (failures) =>
        failures.some((line) => line.includes("0 tracked files"))
          ? null
          : `eol: did not fail closed on 0 tracked files: ${failures.join("; ")}`,
    },
    {
      gate: eol,
      label: "index EOL: CRLF file staged in git index",
      files: { "crlf.txt": "line1\r\nline2\r\n" },
      prepare: (root) => initGitAndCommit(root, ["crlf.txt"]),
      postFail: (failures) =>
        failures.some((line) => line.includes("crlf.txt") && line.includes("i/crlf"))
          ? null
          : `eol: did not report i/crlf on crlf.txt: ${failures.join("; ")}`,
    },
    {
      gate: lockfileHygiene,
      label: "lockfile hygiene: corporate mirror URL and sha1 integrity entry",
      files: {
        "bun.lock": '{\n  "registry": "https://pkgs.dev.azure.com/corp/_packaging/npm/registry/",\n  "integrity": "sha1-tbcaJaTRavokglkt36YvzMYLx9E="\n}\n',
      },
      postFail: (failures) =>
        failures.some((line) => line.includes("pkgs.dev.azure.com")) &&
        failures.some((line) => line.includes("SHA-1"))
          ? null
          : `lockfile-hygiene: expected both mirror and sha1 findings: ${failures.join("; ")}`,
    },
    {
      gate: lockfileHygiene,
      label: "lockfile hygiene: packagefeedproxy, microsoft.io, and ms-feed corporate mirrors",
      files: {
        "bun.lock": [
          "{",
          '  "a": "https://packagefeedproxy.corp.example/npm/",',
          '  "b": "https://feeds.microsoft.io/npm/registry/",',
          '  "c": "https://ms-feed.example.net/registry/"',
          "}",
        ].join("\n") + "\n",
      },
      postFail: (failures) =>
        failures.some((line) => line.includes("packagefeedproxy")) &&
        failures.some((line) => line.includes("microsoft.io")) &&
        failures.some((line) => line.includes("ms-feed"))
          ? null
          : `lockfile-hygiene: expected packagefeedproxy, microsoft.io, and ms-feed findings: ${failures.join("; ")}`,
    },
    {
      gate: locGuard,
      label: "loc-guard: rejects hand-written source file exceeding 1,000 LOC",
      files: {
        "src/oversized.ts": `${"export const line = 1;\n".repeat(MAX_SOURCE_LOC + 1)}`,
      },
      tracked: ["src/oversized.ts"],
      postFail: (failures) =>
        failures.some((line) => line.includes("src/oversized.ts") && line.includes(`${MAX_SOURCE_LOC + 1} lines`))
          ? null
          : `loc-guard: expected src/oversized.ts violation: ${failures.join("; ")}`,
    },
    {
      gate: makeGitleaksGate({ which: () => null, isCI: () => true }),
      label: "gitleaks missing under CI=true fails closed",
      files: { "ok.txt": "clean\n" },
      postFail: (failures) =>
        failures.some((line) => line.includes("CI=true"))
          ? null
          : `gitleaks: did not report CI=true failure when missing: ${failures.join("; ")}`,
    },
    {
      gate: makeGitleaksGate({ which: () => Bun.which("gitleaks") ?? "gitleaks" }),
      label: "gitleaks fails closed when .gitleaks.toml is missing",
      files: { "ok.txt": "clean\n" },
      tracked: ["ok.txt"],
      postFail: (failures) =>
        failures.some((line) => line.includes(".gitleaks.toml is missing"))
          ? null
          : `gitleaks: did not fail closed on missing .gitleaks.toml: ${failures.join("; ")}`,
    },
    ...(HAS_GITLEAKS
      ? [
          {
            gate: gitleaks,
            label: "gitleaks catches a synthetic secret in tracked file",
            files: {
              ".gitleaks.toml": MINIMAL_GITLEAKS_CONFIG,
              "leak.txt": `token=${SYNTHETIC_GH_TOKEN}\n`,
            },
            tracked: [".gitleaks.toml", "leak.txt"],
            postFail: (failures: string[]) =>
              failures.some((line) => line.includes("leak.txt") && line.includes("gitleaks"))
                ? null
                : `gitleaks: did not report leak.txt finding: ${failures.join("; ")}`,
          },
        ]
      : []),
    {
      gate: importSmoke,
      label: "CLI whose import output is not the protocol",
      files: {
        ...STUB_CLI_FILES,
        "internal/cli/testdata/import/placeholder.txt": "fixture placeholder\n",
      },
    },
    {
      gate: tacticSmoke,
      label: "CLI whose tactic output is not the protocol",
      files: STUB_CLI_FILES,
    },
    {
      gate: adaptiveSmoke,
      label: "CLI whose skill and next output is not the protocol",
      files: STUB_CLI_FILES,
    },
    {
      gate: findSmoke,
      label: "CLI whose find output is not the protocol",
      files: STUB_CLI_FILES,
    },
    {
      gate: assessSmoke,
      label: "CLI whose assess output is not the protocol",
      files: STUB_CLI_FILES,
    },
  ];
}

export function goAndSmokePassCases(): PassCase[] {
  return [
    {
      gate: eol,
      label: "index EOL: LF-only tracked file passes",
      files: { "lf.txt": "line1\nline2\n" },
      prepare: (root) => initGitAndCommit(root, ["lf.txt"]),
      postPass: (detail) => (detail.includes("all i/lf") ? null : `eol: unexpected pass detail: ${detail}`),
    },
    {
      gate: lockfileHygiene,
      label: "lockfile hygiene: clean bun.lock passes",
      files: {
        "bun.lock": '{\n  "lockfileVersion": 1,\n  "packages": { "demo": ["demo@1.0.0", "", {}, "sha512-abcdef0123456789abcdef0123456789"] }\n}\n',
      },
    },
    {
      gate: locGuard,
      label: "loc-guard: skips generated file over 1,000 LOC while passing small source",
      files: {
        "src/small.ts": "export const ok = true;\n",
        "desktop/web/src/api/mygo.ts": `// Code generated by \`mygo generate\`. DO NOT EDIT.\n${"export type T = string;\n".repeat(MAX_SOURCE_LOC + 250)}`,
      },
      tracked: ["src/small.ts", "desktop/web/src/api/mygo.ts"],
      postPass: (detail) =>
        detail.includes("1 source files") && detail.includes("1 generated skipped")
          ? null
          : `loc-guard: unexpected pass detail: ${detail}`,
    },
    ...(HAS_GITLEAKS
      ? [
          {
            gate: gitleaks,
            label: "gitleaks ignores gitignored secret files while scanning tracked working tree",
            files: {
              ".gitleaks.toml": MINIMAL_GITLEAKS_CONFIG,
              ".gitignore": ".env\n",
              "clean.txt": "hello\n",
              ".env": `GH_TOKEN=${SYNTHETIC_GH_TOKEN}\n`,
            },
            prepare: (root: string) => initGitAndCommit(root, [".gitleaks.toml", ".gitignore", "clean.txt"]),
            postPass: (detail: string) =>
              detail.includes("0 leaks found")
                ? null
                : `gitleaks: unexpected pass detail: ${detail}`,
          },
        ]
      : []),
  ];
}
