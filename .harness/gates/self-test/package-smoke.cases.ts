/**
 * The package smoke gate's deliberately broken inputs. Both drive the gate
 * over a fixture tree that stands in for an installed package (no installer,
 * no mygo build): one whose data lands inside the install directory — the
 * exact thing the gate exists to catch — and one whose bundled Node runtime
 * is missing, which the layout case must name before any launch.
 *
 * The content scan gets further cases, driven over the same fixture tree with
 * `only: contents` (no package, no launch): one payload that seeds a PDF
 * under another name, a SQLite header, every private-path and `.env` spelling
 * (mixed case included) plus links whose own name and target name private
 * data or an environment file, the internal-only marker and a
 * credential-shaped string in a bundled host — the failure must name every
 * seed and stay silent on the same credential in a third-party file, which
 * this fixture places under the agent tree's own `node_modules`: the lean
 * check refuses that directory on its own, so the credential inside it must
 * stay unnamed too — one synthetic baseline pair (a page file plus the partial
 * extraction) whose byte-identical copies, embedded lines and encoded forms —
 * JSON-escaped, `\uXXXX`-escaped, UTF-16LE — must all be reported while an
 * unrelated line is not, three that drive the lean-tree check (goal 0016) — a
 * shipped `agent/node_modules`, a host that still names the package `openai`,
 * and a host embedding a build machine's account path in bun's per-module
 * comment — one whose installed `agent/THIRD-PARTY-NOTICES.txt` lost one of
 * the licence texts the staging assembled, which the gate's `notices` option
 * requires of the fixture exactly as a real run requires it of the file its
 * own staging wrote. Two more drive cases of their own: a brief over an
 * installed copy whose `agent/durable-host.mjs` is gone must fail by that
 * name before any launch, and a brief whose paused run left no pending
 * durable work must be refused (goal 0016 P3). Three accepted trees close the
 * list: one whose only secret-shaped string sits in a third-party file, one
 * whose host carries urls and clock-shaped text the machine-path scan must
 * read as ordinary content, and one whose notices file carries every text
 * whole.
 *
 * Three cases drive the bundle's Info.plist (goal 0017 P1): a tree whose
 * `.app` plist kept an older `LSMinimumSystemVersion` than the mygo.json it
 * carries declares must fail naming both values, the same tree with the
 * declared value must pass, and one whose nested `Helpers/X.app` plist keeps
 * an older value must pass too, because a nested bundle's plist is not the
 * installed app's — on every OS, so the check is not macOS-only.
 */
import { BASELINE, BASELINE_PARTIAL } from "../../lib/baseline.ts";
import { chmodSync, copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { makePackageSmokeGate } from "../package-smoke.ts";
import { NOTICES_FILE, NODE_VERSION } from "../../lib/package.ts";
import { executable, run } from "../../lib/process.ts";
import { copyProduct, GO_MOD, linkStore, NOTE_SMOKE_SOURCES, patchCopy } from "./fixture.ts";
import type { BrokenCase, PassCase } from "./fixture.ts";
import { FIXTURE_NOTICES, TWIN_NOTICES } from "./package-smoke-units.ts";

export {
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
} from "./package-smoke-units.ts";

/** The four host files a package-shaped fixture tree carries. */
const FIXTURE_HOSTS: Record<string, string> = {
  "build/fixture/agent/tutor-host.mjs": "// fixture\n",
  "build/fixture/agent/anki-host.mjs": "// fixture\n",
  "build/fixture/agent/search-host.mjs": "// fixture\n",
  "build/fixture/agent/durable-host.mjs": "// fixture\n",
};

/** The first bytes of a native executable on this platform, so the layout check reads a real one. */
function runtimeMagic(): number[] {
  if (process.platform === "win32") return [0x4d, 0x5a];
  if (process.platform === "darwin") return [0xcf, 0xfa, 0xed, 0xfe];
  return [0x7f, 0x45, 0x4c, 0x46];
}

/** The runtime path inside a fixture tree, as the gate computes it for this platform. */
function fixtureRuntime(root: string): string {
  return process.platform === "win32"
    ? path.join(root, "build", "fixture", "node", "node.exe")
    : path.join(root, "build", "fixture", "node", "bin", "node");
}

/** The fixture app's binary, as the gate looks it up in a fixture tree. */
function fixtureBinary(root: string): string {
  return path.join(root, "build", "fixture", executable("passquest-desktop"));
}

const FIXTURE_FILES: Record<string, string> = {
  "go.mod": GO_MOD,
  "mygo.json": '{"name": "Pass Quest", "version": "0.0.0"}\n',
  // The desktop surface the gate looks for; the study case replaces it with a real fixture app.
  "cmd/passquest-desktop/main.go": "package main\n\nfunc main() {}\n",
  "desktop/web/src/main.ts": 'document.title = "selftest";\n',
  ...FIXTURE_HOSTS,
};

/** The fixture mygo.json of a case that carries the macOS floor: the value MyGo copies into LSMinimumSystemVersion. */
const FIXTURE_MYGO_MACOS = '{"name": "Pass Quest", "version": "0.0.0", "macos": {"minimumSystemVersion": "26.0"}}\n';

/**
 * The bundle's Info.plist as MyGo writes it (cmd/mygo/bundle.go, infoPlist
 * and writePlistValue: XML, sorted keys, tab-indented), reduced to two keys.
 * Placed where the gate's walk meets it in an installed macOS tree, the
 * `.app`'s `Contents/Info.plist`.
 */
function fixturePlist(minimum: string): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `\t<key>CFBundleIdentifier</key>`,
    `\t<string>com.github.wxxb789.passquest</string>`,
    `\t<key>LSMinimumSystemVersion</key>`,
    `\t<string>${minimum}</string>`,
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n");
}

/** A credential-shaped string built at run time, the way the secrets cases build one. */
function fakeKey(): string {
  return `sk-${"A".repeat(24)}`;
}

/** A failure line with Windows separators normalised: gates print absolute platform paths. */
const slashed = (line: string): string => line.replace(/\\/g, "/");

/**
 * The link seeds the last prepared fixture created. Windows refuses a
 * symlink to a process without the symlink privilege (EPERM); that case then
 * skips exactly those seeds, says so in its output, and still runs every
 * other seed.
 */
let linkSeeds: string[] = [];

/**
 * An independently authored stand-in for a baseline page: the scan reads
 * whatever baseline the tree carries. The first line carries the shapes a
 * real page carries — leading whitespace, a double quote, a character
 * outside the BMP — so one page text stands for every encoding the scan
 * claims to see through; the second is under the scan's 40-byte floor.
 */
const PAGE_LINE = 'A synthetic page line long enough to stand for the baseline text, "quoted" 🔒.';
const PAGE_TEXT = `   ${PAGE_LINE}\nA second line, short.\n`;
/** The same line with its quote and its surrogate pair written as `\uXXXX` escapes. */
const ESCAPED_PAGE_LINE = PAGE_LINE.replaceAll('"', "\\u0022").replace("🔒", "\\ud83d\\udd12");

/** A non-page baseline file, so a byte-identical copy of it can be told from a line match. */
const MANIFEST_TEXT = "page\tsection\tsource\tbytes\tchars_no_ws\n001\tsynthetic\tnative\t1\t1\n";
/** A synthetic stand-in for the earlier partial extraction, one needle-length line and one short line. */
const PARTIAL_LINE = "A synthetic stand-in for the earlier partial extraction, long enough to matter.";
const PARTIAL_TEXT = `${PARTIAL_LINE}\nSecond line.\n`;

/** The pin source texts a case hands the gate, in the shapes the repository's own files carry them. */
function pinSourceTexts(version: string): Record<string, string> {
  return {
    "mise.toml": `[tools]\nnode = "${version}"\n`,
    ".github/workflows/gate.yml": `- uses: actions/setup-node@v4\n  with:\n    node-version: "${version}"\n`,
    "docs/install.md": `notices the inlined code requires and a pinned Node ${version} runtime, so the agent features run on the\n`,
    "docs/install.zh-CN.md": `AppImage。每个包都自带桌面应用、四个 agent host 脚本、内联代码所需的第三方声明，以及固定版本的\nNode ${version} 运行时，所以 agent 功能用包内自带的 Node 运行\n`,
    ".harness/lib/package.ts": ` * agent hosts, the pinned Node ${version} LTS runtime and the app icon. A host that\n`,
  };
}

/**
 * The responses brief over a copied product whose durable host drops the
 * responses branch: the tree is the installed copy — the repository CLI at the
 * app's path, the repository's own hosts and package store, and a real Node
 * runtime — so the case's seed configures the responses model through the real
 * CLI, and the patched host refuses the endpoint the installed run is carrying.
 */
async function dropTheResponsesBranch(root: string): Promise<string | null> {
  if (copyProduct(root, [...NOTE_SMOKE_SOURCES, "bun.lock", "mygo.json"]) === 0) {
    return "no product source was copied into the fixture root";
  }
  linkStore(root);
  const patch = patchCopy(root, "agent/durable-host.mjs", '  if (path.endsWith("/responses")) return "responses";\n', "");
  if (patch) return patch;
  // The installed entry passes its resources directory into cli.Run; a fixture
  // build is a dev build, so the fixture wires the tree itself (no PASSQUEST_* pin).
  writeFileSync(
    path.join(root, "cmd", "passquest-desktop", "main.go"),
    `package main

import (
	"os"
	"path/filepath"

	"github.com/wxxb789/passquest/internal/cli"
)

func main() {
	exe, _ := os.Executable()
	os.Exit(cli.Run(os.Args[1:], cli.Options{Resources: filepath.Dir(exe)}))
}
`,
  );
  const node = Bun.which("node");
  if (node === null) return "node is not on PATH";
  const runtime = path.join(root, "node", process.platform === "win32" ? "node.exe" : path.join("bin", "node"));
  mkdirSync(path.dirname(runtime), { recursive: true });
  copyFileSync(node, runtime);
  if (process.platform !== "win32") chmodSync(runtime, 0o755);
  const build = await run(executable("go"), ["build", "-o", path.join(root, executable("passquest-desktop")), "./cmd/passquest-desktop"], { cwd: root });
  return build.code === 0 ? null : `the fixture CLI did not build: ${build.stderr || build.stdout}`;
}

export function packageSmokeCases(): BrokenCase[] {
  return [
    {
      gate: makePackageSmokeGate({
        installedTree: "build/fixture",
        only: ["contents"],
        nodePinSources: {
          ...pinSourceTexts(NODE_VERSION),
          "mise.toml": `[tools]\nnode = "22"\n`,
          "docs/install.md": "notices the inlined code requires and a pinned Node 22.23.5 runtime, so the agent features run on the\n",
        },
      }),
      label: "package whose pinned Node runtime disagrees with two sources that carry it",
      files: { ...FIXTURE_FILES },
      postFail: (failures) => {
        const expected = [
          `mise.toml: pinned Node reads 22, want ${NODE_VERSION}`,
          `docs/install.md: pinned Node reads 22.23.5, want ${NODE_VERSION}`,
        ];
        const missing = expected.filter((line) => !failures.includes(line));
        if (missing.length > 0) {
          return `package-smoke: the pin check did not name ${missing.join("; ")} (${failures.slice(0, 3).join("; ")})`;
        }
        const extra = failures.filter((line) => !expected.includes(line));
        if (extra.length > 0) return `package-smoke: the pin check reported a source that agrees (${extra.slice(0, 3).join("; ")})`;
        return null;
      },
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["study"] }),
      label: "installed app whose data lands inside the install directory",
      files: {
        ...FIXTURE_FILES,
        // The gate builds the repository CLI before the study case runs; the
        // data-location check fails before any CLI call, so a stub is enough.
        "cmd/passquest/main.go": "package main\n\nfunc main() {}\n",
        // Boots a Today-shaped window, but keeps its database in its own directory.
        "cmd/passquest-desktop/main.go": `package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

func main() {
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Join(filepath.Dir(exe), "Pass Quest")
		if os.MkdirAll(dir, 0o700) == nil {
			_ = os.WriteFile(filepath.Join(dir, "passquest.sqlite"), []byte("fixture"), 0o600)
		}
	}
	document, _ := json.Marshal(map[string]any{"ok": true, "value": map[string]any{
		"textLength": 900, "stageChildren": 3, "stageTextLength": 800, "errorBars": 0, "ready": true, "probe": "clear", "opaqueErrors": 0,
	}})
	_ = os.WriteFile(os.Getenv("PASSQUEST_DESKTOP_RESULT"), document, 0o600)
}
`,
      },
      prepare: async (root) => {
        const runtime = fixtureRuntime(root);
        mkdirSync(path.dirname(runtime), { recursive: true });
        writeFileSync(runtime, Buffer.from([...runtimeMagic(), 0, 0, 0, 0]));
        const binary = fixtureBinary(root);
        mkdirSync(path.dirname(binary), { recursive: true });
        const build = await run(executable("go"), ["build", "-o", binary, "./cmd/passquest-desktop"], { cwd: root });
        return build.code === 0 ? null : `the fixture app did not build: ${build.stderr || build.stdout}`;
      },
      postFail: (failures) =>
        failures.some((line) => line.startsWith("study: the first launch wrote its database inside the install directory:"))
          ? null
          : `package-smoke: did not report data inside the install directory: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["cli-runtime"] }),
      label: "installed CLI whose data root is not the app's per-user directory",
      files: {
        ...FIXTURE_FILES,
        // The installed binary in CLI mode keeps its database in its own
        // directory and says so in the notice's own words: the case must fail
        // the both-directions check, naming the directory it resolved beside
        // the per-user root the app's resolution produces.
        "cmd/passquest-desktop/main.go": `package main

import (
	"fmt"
	"os"
	"path/filepath"
)

func main() {
	if len(os.Args) < 2 {
		return
	}
	exe, _ := os.Executable()
	dir := filepath.Join(filepath.Dir(exe), "data")
	_ = os.MkdirAll(dir, 0o700)
	target := filepath.Join(dir, "passquest.sqlite")
	_ = os.WriteFile(target, []byte("fixture"), 0o600)
	fmt.Fprintf(os.Stderr, "passquest: a database from the old default location exists at %s; the command line now uses %s. Pass Quest will not move it; move or merge it yourself.\\n",
		filepath.Join(filepath.Dir(exe), ".passquest", "passquest.sqlite"), target)
	fmt.Println(\`{"state":"verified","result":"verified","provider":"stub"}\`)
}
`,
      },
      prepare: async (root) => {
        const runtime = fixtureRuntime(root);
        mkdirSync(path.dirname(runtime), { recursive: true });
        writeFileSync(runtime, Buffer.from([...runtimeMagic(), 0, 0, 0, 0]));
        const binary = fixtureBinary(root);
        mkdirSync(path.dirname(binary), { recursive: true });
        const build = await run(executable("go"), ["build", "-o", binary, "./cmd/passquest-desktop"], { cwd: root });
        return build.code === 0 ? null : `the fixture app did not build: ${build.stderr || build.stdout}`;
      },
      postFail: (failures) =>
        failures.some(
          (line) => line.startsWith("cli-runtime: the installed CLI resolved its database elsewhere") && line.includes("the app's per-user root holds"),
        )
          ? null
          : `package-smoke: did not report the CLI's own data root: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["layout"] }),
      label: "installed tree whose bundled Node runtime is missing",
      files: FIXTURE_FILES,
      postFail: (failures) =>
        failures.some((line) => line.startsWith("layout: the installed tree is missing") && line.includes("node"))
          ? null
          : `package-smoke: did not report the missing runtime: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["brief"] }),
      label: "installed brief paused before its durable work was enqueued",
      files: {
        ...FIXTURE_FILES,
        // A fixture cannot run the real host, so the installed binary answers
        // the case's own calls: the seeding CLI accepts everything, and the
        // installed binary reports the shape a pause that lands before the
        // durable submit produces — a paused run whose status snapshot carries
        // no pending work. The brief case must refuse to resume it: that
        // snapshot is what the window's Resume relies on, so the case stops at
        // that precondition and the window never launches — an installed copy
        // needs no window behaviour here. The fixture never reaches the stub,
        // so the case asks for no pause either: lib/host-control.ts pauses a
        // live host only once the stub has recorded its request.
        "cmd/passquest/main.go": `package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "import" {
		fmt.Println("{\\"source\\":{\\"id\\":\\"fixture-source\\"}}")
		return
	}
	fmt.Println("{}")
}
`,
        "cmd/passquest-desktop/main.go": `package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 3 {
		return
	}
	switch os.Args[2] {
	case "start":
		fmt.Println(\`{"state":"paused","run":{"run_id":"run-20261120T000000Z-00000000"}}\`)
		os.Exit(4)
	case "status":
		fmt.Println(\`{"state":"paused","durable":{"snapshot":{"pending_tasks":0,"unsettled_submissions":0}}}\`)
	}
}
`,
      },
      prepare: async (root) => {
        const runtime = fixtureRuntime(root);
        mkdirSync(path.dirname(runtime), { recursive: true });
        writeFileSync(runtime, Buffer.from([...runtimeMagic(), 0, 0, 0, 0]));
        const binary = fixtureBinary(root);
        mkdirSync(path.dirname(binary), { recursive: true });
        const build = await run(executable("go"), ["build", "-o", binary, "./cmd/passquest-desktop"], { cwd: root });
        return build.code === 0 ? null : `the fixture app did not build: ${build.stderr || build.stdout}`;
      },
      postFail: (failures) =>
        failures.some((line) => line.startsWith("brief: the paused run left no pending durable work"))
          ? null
          : `package-smoke: did not report the paused run without durable work: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["brief"] }),
      label: "installed brief whose durable host is missing",
      files: {
        ...FIXTURE_FILES,
        // The gate builds the repository CLI before the brief case runs; the
        // case stops before any CLI call, so a stub is enough.
        "cmd/passquest/main.go": "package main\n\nfunc main() {}\n",
      },
      prepare: async (root) => {
        // A copy that lost agent/durable-host.mjs: the case must name the
        // missing file itself (goal 0016 P3's guard, reached here) instead of
        // leaving it to a resolution error that would list the cwd's and the
        // exe's neighbours.
        rmSync(path.join(root, "build", "fixture", "agent", "durable-host.mjs"), { force: true });
        const runtime = fixtureRuntime(root);
        mkdirSync(path.dirname(runtime), { recursive: true });
        writeFileSync(runtime, Buffer.from([...runtimeMagic(), 0, 0, 0, 0]));
        return null;
      },
      postFail: (failures) =>
        failures.some((line) => line.startsWith("brief: the installed app carries no agent/durable-host.mjs"))
          ? null
          : `package-smoke: did not report the missing durable host by name: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: ".", only: ["brief-responses"] }),
      label: "installed Responses brief whose durable host drops the responses branch",
      files: {},
      prepare: dropTheResponsesBranch,
      postFail: (failures) =>
        failures.some(
          (line) =>
            line.startsWith("brief-responses: the installed run did not pause") &&
            line.includes("model endpoint must end in /chat/completions or /responses"),
        )
          ? null
          : `package-smoke: did not report the Responses refusal by name: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed agent tree carrying node_modules",
      files: {
        ...FIXTURE_FILES,
        // A package ships no third-party package at all (goal 0016): the
        // contents scan's lean-tree check must name the directory.
        "build/fixture/agent/node_modules/openai/package.json": `{"name": "openai", "version": "0.0.0"}\n`,
      },
      postFail: (failures) =>
        failures.some((line) => slashed(line).includes("agent/node_modules") && line.includes("directory"))
          ? null
          : `package-smoke: did not report the shipped node_modules: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed agent host naming a package specifier",
      files: {
        ...FIXTURE_FILES,
        // Every host ships as one self-contained bundle (goal 0016): a staged
        // host that still names a package is a tree that cannot run where it
        // lands, and no node_modules travels beside it.
        "build/fixture/agent/durable-host.mjs": `import { OpenAI } from "openai";\n`,
      },
      postFail: (failures) =>
        failures.some((line) => slashed(line).includes("agent/durable-host.mjs") && line.includes(`names the specifier "openai"`))
          ? null
          : `package-smoke: did not report the host's package specifier: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed agent file embedding a machine path",
      files: {
        ...FIXTURE_FILES,
        // bun writes each module's path as a comment at the top of the
        // bundle; an entry outside the checkout made it absolute, so the
        // shipped file named the build machine's account and temp directory
        // (goal 0016's review, the leak this case exists for).
        "build/fixture/agent/durable-host.mjs": `// C:/Users/runneradmin/AppData/Local/Temp/passquest-agent-entry-abc123/entry.mjs\n`,
      },
      postFail: (failures) =>
        failures.some((line) => slashed(line).includes("agent/durable-host.mjs") && line.includes("embeds the machine path"))
          ? null
          : `package-smoke: did not report the machine path in the installed host: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"], notices: FIXTURE_NOTICES.required }),
      label: "installed notices file that lost a licence text",
      files: {
        ...FIXTURE_FILES,
        // The file staging assembled, with one inlined package's own licence
        // text deleted: the header survives, so only the body's absence can
        // catch it (goal 0016 P4).
        "build/fixture/agent/THIRD-PARTY-NOTICES.txt": FIXTURE_NOTICES.deleted,
      },
      postFail: (failures) =>
        failures.some((line) => line.includes(NOTICES_FILE) && line.includes("does not carry the text of partial-json@0.1.7 / LICENSE"))
          ? null
          : `package-smoke: did not report the licence text missing from the installed notices file: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"], notices: TWIN_NOTICES.required }),
      label: "installed notices file that lost one of two identical licence texts",
      files: {
        ...FIXTURE_FILES,
        // Two of the installed file's sections share one body, as several of
        // the real file's do: the first section's body is deleted and its
        // header kept, so that exact text is still in the file under the
        // second section's header, and only a whole-section check sees the
        // loss (goal 0016 P4).
        "build/fixture/agent/THIRD-PARTY-NOTICES.txt": TWIN_NOTICES.oneBodyShort,
      },
      postFail: (failures) =>
        failures.some((line) => line.includes(NOTICES_FILE) && line.includes(`does not carry the text of ${TWIN_NOTICES.required.texts[0]!.label}`))
          ? null
          : `package-smoke: did not report the section whose body was deleted while an identical body stayed: ${failures.slice(0, 3).join("; ")}`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed payload seeded with forbidden content",
      files: {
        ...FIXTURE_FILES,
        "build/fixture/vendor/handbook.txt": "%PDF-1.7\n1 0 obj\n",
        "build/fixture/vendor/cache.dat": "SQLite format 3\u0000fixture bytes\n",
        "build/fixture/data/private/x.txt": "private source\n",
        "build/fixture/data/local/x.txt": "private source\n",
        "build/fixture/.PassQuest/x.txt": "private source\n",
        "build/fixture/Local-Data/x.txt": "private source\n",
        "build/fixture/.env": "TOKEN=fixture\n",
        "build/fixture/config/.env.production": "TOKEN=fixture\n",
        // The internal-only marker, assembled at run time so this file holds no full marker text.
        "build/fixture/vendor/marked.bin": `${["仅限", "内部", "使用"].join("")}\n`,
        "build/fixture/agent/tutor-host.mjs": `// fixture\nconst key = "${fakeKey()}";\n`,
        "build/fixture/agent/node_modules/vendor/index.mjs": `const key = "${fakeKey()}";\n`,
      },
      prepare: async (root) => {
        linkSeeds = [];
        for (const [link, target] of [
          ["vendor/private-data-link", "../data/private/x.txt"],
          ["vendor/environment-link", "../../config/.env"],
        ] as const) {
          try {
            symlinkSync(target, path.join(root, "build", "fixture", link), "file");
            linkSeeds.push(link);
          } catch (error) {
            if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") {
              return `the link seed ${link} could not be created: ${error instanceof Error ? error.message : String(error)}`;
            }
            process.stdout.write(`    package-smoke self-test: link seed ${link} skipped (symlinkSync EPERM)\n`);
          }
        }
        return null;
      },
      postFail: (failures) => {
        const seeds: Array<[string, string]> = [
          ["vendor/handbook.txt", "PDF"],
          ["vendor/cache.dat", "SQLite"],
          ["data/private/x.txt", "private path"],
          ["data/local/x.txt", "private path"],
          [".PassQuest/x.txt", "private path"],
          ["Local-Data/x.txt", "private path"],
          [".env", "environment file"],
          ["config/.env.production", "environment file"],
          ["vendor/marked.bin", "internal-only source marker"],
          ["agent/tutor-host.mjs", "credential-shaped string"],
          ["vendor/private-data-link", "names private data"],
          ["vendor/environment-link", "environment file"],
        ];
        const expected = seeds.filter(([name]) => !name.includes("link") || linkSeeds.includes(name));
        const missing = expected.filter(([name, reason]) => !failures.some((line) => slashed(line).includes(name) && line.includes(reason)));
        if (missing.length > 0) {
          return `package-smoke: the content scan did not name ${missing.map(([name]) => name).join(", ")}: ${failures.slice(0, 6).join("; ")}`;
        }
        if (failures.some((line) => slashed(line).includes("node_modules/vendor"))) {
          return "package-smoke: the content scan reported the credential in a third-party file";
        }
        return null;
      },
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed payload holding baseline text in its encoded forms",
      files: {
        ...FIXTURE_FILES,
        [`${BASELINE}/pages/page-001.txt`]: PAGE_TEXT,
        [`${BASELINE}/manifest.tsv`]: MANIFEST_TEXT,
        [BASELINE_PARTIAL]: PARTIAL_TEXT,
        // The page and a non-page baseline file, copied whole: only their
        // hashes can tell them from a file that merely holds a line.
        "build/fixture/vendor/copied-page.txt": PAGE_TEXT,
        "build/fixture/vendor/copied-manifest.tsv": MANIFEST_TEXT,
        // The first line, indent stripped and sharing a physical line with other bytes.
        "build/fixture/vendor/report.txt": `notes: ${PAGE_LINE} — see the appendix\n`,
        // The page as a JSON string: its quote, its newlines and its padlock arrive escaped.
        "build/fixture/vendor/page.json": JSON.stringify({ page: PAGE_TEXT }),
        // The same line with its quote and its surrogate pair as `\uXXXX` escapes.
        "build/fixture/vendor/escaped.txt": `${ESCAPED_PAGE_LINE}\n`,
        // The earlier partial extraction, copied whole and embedded mid-line.
        "build/fixture/vendor/the-2025-copy.txt": PARTIAL_TEXT,
        "build/fixture/vendor/the-2025-line.txt": `excerpt: ${PARTIAL_LINE} (unreviewed)\n`,
        // The negative: an unrelated English line of the same length class.
        "build/fixture/vendor/notes.txt": "An unrelated English line, longer than forty bytes, about something else.\n",
      },
      // The UTF-16LE copies are bytes no template literal can spell: one with
      // the BOM, one without it, which only the mostly-NUL odd positions tell
      // from a binary.
      prepare: async (root) => {
        const vendor = path.join(root, "build", "fixture", "vendor");
        const wide = Buffer.from(PAGE_TEXT, "utf16le");
        writeFileSync(path.join(vendor, "page-utf16.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), wide]));
        writeFileSync(path.join(vendor, "page-utf16-nobom.txt"), wide);
        return null;
      },
      postFail: (failures) => {
        const lines = failures.map(slashed);
        const wants: Array<[string, string]> = [
          ["vendor/copied-page.txt", `byte-identical to ${BASELINE}/pages/page-001.txt`],
          ["vendor/copied-manifest.tsv", `byte-identical to ${BASELINE}/manifest.tsv`],
          ["vendor/report.txt", `a line of ${BASELINE}/pages/page-001.txt`],
          ["vendor/page.json", `a line of ${BASELINE}/pages/page-001.txt`],
          ["vendor/escaped.txt", `a line of ${BASELINE}/pages/page-001.txt`],
          ["vendor/page-utf16.txt", `a line of ${BASELINE}/pages/page-001.txt`],
          ["vendor/page-utf16-nobom.txt", `a line of ${BASELINE}/pages/page-001.txt`],
          ["vendor/the-2025-copy.txt", `byte-identical to ${BASELINE_PARTIAL}`],
          ["vendor/the-2025-line.txt", `a line of ${BASELINE_PARTIAL}`],
        ];
        const missing = wants.filter(([name, reason]) => !lines.some((line) => line.includes(name) && line.includes(reason)));
        if (missing.length > 0) {
          return `package-smoke: the content scan did not report ${missing.map(([name]) => name).join(", ")}: ${failures.slice(0, 8).join("; ")}`;
        }
        if (lines.some((line) => line.includes("vendor/notes.txt"))) {
          return `package-smoke: the content scan reported the unrelated line: ${failures.slice(0, 4).join("; ")}`;
        }
        return null;
      },
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed bundle whose Info.plist kept an older minimum than mygo.json declares",
      files: {
        ...FIXTURE_FILES,
        // MyGo copies the declared floor into LSMinimumSystemVersion verbatim,
        // and the effective floor is the higher of that key and the Mach-O's
        // minos — 13.0 from the Go 1.27 linker — so the key binds and an older
        // value would open on a macOS between the linker's minos and the
        // declared floor (goal 0017 P1). The failure must name both values.
        "mygo.json": FIXTURE_MYGO_MACOS,
        "build/fixture/Contents/Info.plist": fixturePlist("13.0"),
      },
      postFail: (failures) => {
        const line = failures.map(slashed).find((entry) => entry.includes("Contents/Info.plist"));
        if (line === undefined || !line.includes('"13.0"') || !line.includes('"26.0"')) {
          return `package-smoke: the content scan did not report the plist minimum against both values: ${failures.slice(0, 3).join("; ")}`;
        }
        return null;
      },
    },
  ];
}

export function packageSmokePassCases(): PassCase[] {
  return [
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "third-party file outside the agent tree with a credential-shaped string",
      files: {
        ...FIXTURE_FILES,
        "build/fixture/vendor/@vendor/sdk/index.mjs": `const key = "${fakeKey()}";\n`,
      },
      postPass: (detail) =>
        detail.includes("contents scan:")
          ? null
          : `package-smoke: the content scan completed without a scan line (${detail})`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed agent host carrying urls and clock-shaped text",
      files: {
        ...FIXTURE_FILES,
        // The machine-path scan reads drive paths and user or temp
        // directories, not a colon after any text: a host's urls and time
        // strings are ordinary content (goal 0016).
        "build/fixture/agent/search-host.mjs": `const base = "https://example.com/v1";\nconst at = "12:30";\n`,
      },
      postPass: (detail) =>
        detail.includes("contents scan:")
          ? null
          : `package-smoke: the content scan completed without a scan line (${detail})`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"], notices: FIXTURE_NOTICES.required }),
      label: "installed notices file carrying every licence text",
      files: {
        ...FIXTURE_FILES,
        // The same file the broken case carries one text short of: the
        // contents check must accept it, and its failure there must be the
        // missing text and nothing else (goal 0016 P4).
        "build/fixture/agent/THIRD-PARTY-NOTICES.txt": FIXTURE_NOTICES.whole,
      },
      postPass: (detail) =>
        detail.includes("contents scan:")
          ? null
          : `package-smoke: the content scan completed without a scan line (${detail})`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed bundle whose Info.plist declares the minimum mygo.json states",
      files: {
        ...FIXTURE_FILES,
        // The counterpart of the broken case above (goal 0017 P1): the scan
        // must accept the declared floor, and its pass line names the value it
        // checked, so a check that stopped running shows here too.
        "mygo.json": FIXTURE_MYGO_MACOS,
        "build/fixture/Contents/Info.plist": fixturePlist("26.0"),
      },
      postPass: (detail) =>
        detail.includes("Contents/Info.plist declares LSMinimumSystemVersion 26.0")
          ? null
          : `package-smoke: the content scan did not report the checked plist minimum (${detail})`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"] }),
      label: "installed bundle whose nested app Info.plist kept an older minimum",
      files: {
        ...FIXTURE_FILES,
        // The scan reads the bundle at the tree's root only (goal 0017 P1):
        // the root plist carries the declared floor, and the nested
        // `Helpers/X.app` plist, which is not the installed app's, must not
        // fail the tree even though its value is older.
        "mygo.json": FIXTURE_MYGO_MACOS,
        "build/fixture/Contents/Info.plist": fixturePlist("26.0"),
        "build/fixture/Helpers/X.app/Contents/Info.plist": fixturePlist("13.0"),
      },
      postPass: (detail) =>
        detail.includes("Contents/Info.plist declares LSMinimumSystemVersion 26.0")
          ? null
          : `package-smoke: the content scan did not report the checked plist minimum (${detail})`,
    },
    {
      gate: makePackageSmokeGate({ installedTree: "build/fixture", only: ["contents"], nodePinSources: pinSourceTexts(NODE_VERSION) }),
      label: "package whose pinned Node runtime agrees with every source that carries it",
      files: { ...FIXTURE_FILES },
      postPass: (detail) =>
        detail.includes("node pin:") && detail.includes(`agree on Node ${NODE_VERSION}`)
          ? null
          : `package-smoke: the pass line does not report the pin check (${detail})`,
    },
  ];
}
