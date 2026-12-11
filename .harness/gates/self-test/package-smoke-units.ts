import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { noticesProblems } from "../package-smoke/contents.ts";
import { compareDatabases, rowCountProblems } from "../package-smoke/upgrade.ts";
import { assembleNotices } from "../../lib/notices.ts";
import type { BundlePackage, NoticeSource, NoticeText, StagedNotices } from "../../lib/notices.ts";
import { packageNaming } from "../../lib/package-build.ts";
import {
  AGENT_DIR,
  assertLeanAgentTree,
  bundleEntrySource,
  bundlePackages,
  emptyInlinedSetProblem,
  LOCK_FILE,
  lockedVersions,
  lockProblems,
  NOTICES_FILE,
  noticeSource,
  runtimeResolutionUses,
  stageAgent,
} from "../../lib/package.ts";
import type { NoticeFs } from "../../lib/package.ts";

/** The 80-column rule the assembled notices file puts above and below every header (notices.ts, RULE). */
const SECTION_RULE = "=".repeat(80);

const FIXTURE_LICENCES: readonly NoticeText[] = [
  { label: "openai@7.19.0 / LICENSE", text: "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n" },
  { label: "partial-json@0.1.7 / LICENSE", text: "MIT License\n\nCopyright (c) 2023 Promplate Dev Team\n" },
];

/** A notices source over a fixture's files: read by path, and list the names under a directory. */
function fixtureSource(files: Record<string, string>): NoticeSource {
  return {
    read: (file) => files[file],
    list: (dir) => {
      const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      const names = new Set<string>();
      for (const file of Object.keys(files)) {
        if (file.startsWith(prefix)) names.add(file.slice(prefix.length).split(path.sep)[0]);
      }
      return [...names].sort();
    },
  };
}

function fixtureNotices(): { required: StagedNotices; whole: string; deleted: string } {
  const base = process.platform === "win32" ? "C:\\fixture" : "/fixture";
  const root = (...parts: string[]): string => path.join(base, "node_modules", ...parts);
  const [first, second] = FIXTURE_LICENCES;
  const openai = root("openai");
  const partial = root("partial-json");
  const files: Record<string, string> = {
    [path.join(openai, "package.json")]: JSON.stringify({ name: "openai", version: "7.19.0", license: "Apache-2.0" }),
    [path.join(openai, "LICENSE")]: first.text,
    [path.join(partial, "package.json")]: JSON.stringify({ name: "partial-json", version: "0.1.7", license: "MIT", author: "Promplate Dev Team" }),
    [path.join(partial, "LICENSE")]: second.text,
  };
  const whole = assembleNotices(
    [
      { name: "openai", version: "7.19.0", root: openai },
      { name: "partial-json", version: "0.1.7", root: partial },
    ],
    fixtureSource(files),
  ).text;
  return {
    required: { packages: [{ name: "openai", version: "7.19.0" }, { name: "partial-json", version: "0.1.7" }], texts: FIXTURE_LICENCES },
    whole,
    deleted: whole.split(second.text).join(""),
  };
}

export const FIXTURE_NOTICES = fixtureNotices();

function twinNotices(): { required: StagedNotices; whole: string; oneBodyShort: string } {
  const base = process.platform === "win32" ? "C:\\fixture" : "/fixture";
  const root = (...parts: string[]): string => path.join(base, "node_modules", ...parts);
  const alpha = root("@earendil-works", "alpha");
  const beta = root("@earendil-works", "beta");
  const files: Record<string, string> = {
    [path.join(alpha, "package.json")]: JSON.stringify({ name: "@earendil-works/alpha", version: "1.5.2", license: "MIT", author: "Earendil Works" }),
    [path.join(beta, "package.json")]: JSON.stringify({ name: "@earendil-works/beta", version: "1.5.2", license: "MIT", author: "Earendil Works" }),
  };
  const assembly = assembleNotices(
    [
      { name: "@earendil-works/alpha", version: "1.5.2", root: alpha },
      { name: "@earendil-works/beta", version: "1.5.2", root: beta },
    ],
    fixtureSource(files),
  );
  const [first, second] = assembly.texts;
  const firstSection = `${SECTION_RULE}\n${first.label}\n${SECTION_RULE}\n`;
  const secondSection = `${SECTION_RULE}\n${second.label}\n${SECTION_RULE}\n`;
  const whole = ["Third-party notices", "", firstSection + first.text, secondSection + second.text].join("\n");
  return {
    required: { packages: assembly.packages, texts: assembly.texts },
    whole,
    oneBodyShort: whole.replace(firstSection + first.text, () => firstSection),
  };
}

export const TWIN_NOTICES = twinNotices();

export function packageNamingProblem(): string | null {
  const fixture = packageNaming('{"name": "Pass Quest", "version": "0.0.0"}');
  if (fixture.identifier !== "com.mygo.passquest") {
    return `package naming: the fixture mygo.json (no identifier) derives ${fixture.identifier}, want com.mygo.passquest (cmd/mygo/config.go applyDefaults)`;
  }
  if (fixture.slug !== "pass-quest") return `package naming: the fixture mygo.json derives the slug ${fixture.slug}, want pass-quest`;
  const empty = packageNaming('{"name": "!!!", "version": "0.0.0"}');
  if (empty.identifier !== "com.mygo.app") return `package naming: a name with no letters or digits derives ${empty.identifier}, want com.mygo.app`;
  const given = packageNaming('{"name": "Pass Quest", "version": "0.0.0", "identifier": "com.github.wxxb789.passquest"}');
  if (given.identifier !== "com.github.wxxb789.passquest") return `package naming: the explicit identifier became ${given.identifier}`;
  const display = packageNaming('{"name": "Pass Quest", "version": "0.0.0", "windows": {"displayName": "Pass Quest: Dev?"}}');
  if (display.shortcut !== "Pass Quest- Dev-") {
    return `package naming: windows.displayName derives the shortcut ${JSON.stringify(display.shortcut)}, want "Pass Quest- Dev-" (cmd/mygo/config.go shortcutName and fsName)`;
  }
  return null;
}

export function upgradeComparisonProblem(): string | null {
  const dir = mkdtempSync(path.join(tmpdir(), "passquest-upgrade-compare-"));
  const family = (name: string) => path.join(dir, `${name}.sqlite`);
  const write = (
    file: string,
    options: { changedFront?: string; newer?: boolean; droppedRow?: boolean; droppedColumn?: boolean } = {},
  ): void => {
    const db = new Database(file);
    db.run(`CREATE TABLE notes (note_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, front TEXT NOT NULL)`);
    db.run(`CREATE TABLE note_outbox (note_id TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (note_id, revision))`);
    db.run(`INSERT INTO notes (note_id, revision, front) VALUES ('pq-1', 1, '${options.changedFront ?? "closes at 4 p.m."}')`);
    if (!options.droppedRow) db.run(`INSERT INTO notes (note_id, revision, front) VALUES ('pq-2', 1, 'opens at 9 a.m.')`);
    if (!options.droppedRow) db.run(`INSERT INTO note_outbox (note_id, revision, status) VALUES ('pq-1', 1, 'drained')`);
    if (options.newer) {
      db.run(`ALTER TABLE notes ADD COLUMN anki_state TEXT NOT NULL DEFAULT 'local'`);
      db.run(`CREATE TABLE learner_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      db.run(`INSERT INTO notes (note_id, revision, front) VALUES ('pq-3', 1, 'accepted after the upgrade')`);
    }
    if (options.droppedRow) db.run(`DROP TABLE note_outbox`);
    if (options.droppedColumn) db.run(`ALTER TABLE notes DROP COLUMN front`);
    db.close();
  };
  try {
    const before = family("before");
    const same = family("same");
    const changed = family("changed");
    const newer = family("newer");
    const lossy = family("lossy");
    const column = family("column");
    write(before);
    write(same);
    write(changed, { changedFront: "closes at 6 p.m." });
    write(newer, { newer: true });
    write(lossy, { droppedRow: true });
    write(column, { droppedColumn: true });
    const clean = compareDatabases(before, same);
    if (clean.problems.length > 0) return `the upgrade comparison reports ${clean.problems.join("; ")} for identical databases`;
    if (clean.tables.length !== 2 || clean.rows !== 3 || clean.fields !== 9) {
      return `the upgrade comparison counted ${clean.tables.length} table(s), ${clean.rows} row(s) and ${clean.fields} field(s), want 2, 3 and 9`;
    }
    const altered = compareDatabases(before, changed);
    const problem = altered.problems.join("; ");
    for (const want of ["notes", "note_id=s:pq-1", "column front"]) {
      if (!problem.includes(want)) {
        return `the change to one field is not reported as ${want}: ${problem === "" ? "no problem" : problem}`;
      }
    }
    const allowed = compareDatabases(before, newer);
    if (allowed.problems.length > 0) return `a new column, table and row are reported as differences: ${allowed.problems.join("; ")}`;
    if (allowed.rows !== 3 || allowed.fields !== 9) {
      return `the comparison over the newer fixture counted ${allowed.rows} row(s) and ${allowed.fields} field(s), want the old schema's 3 and 9`;
    }
    const lost = compareDatabases(before, lossy).problems.join("; ");
    for (const want of ["table note_outbox is missing after the upgrade", "row notes note_id=s:pq-2 is missing after the upgrade"]) {
      if (!lost.includes(want)) {
        return `a dropped old table and a deleted old row in one fixture are not both reported: want ${want}, got ${lost === "" ? "no problem" : lost}`;
      }
    }
    if (rowCountProblems(before, same).length > 0) return `the row-count check reports ${rowCountProblems(before, same).join("; ")} for identical databases`;
    for (const [name, fixture] of [["a deleted row", lossy], ["an added row", newer]] as const) {
      const counted = rowCountProblems(before, fixture).join("; ");
      if (!counted.includes("table notes")) return `the row-count check does not report ${name} in notes: ${counted === "" ? "no problem" : counted}`;
    }
    const lostColumn = compareDatabases(before, column).problems.join("; ");
    const wantColumn = "table notes lost column(s) front";
    if (!lostColumn.includes(wantColumn)) {
      return `a dropped old column is not reported as ${wantColumn}: ${lostColumn === "" ? "no problem" : lostColumn}`;
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function stagingRefusalsProblem(): Promise<string | null> {
  const refused: Array<[string, string]> = [
    ["a computed import argument", `const name = "no-such-package";\nawait import(name);\n`],
    ["a computed require argument", `const name = "no-such-package";\nrequire(name);\n`],
    ["an import argument concatenated after the quote", `await import("open" + "ai");\n`],
    ["a require argument built with .concat", `require("pkg-".concat(kind));\n`],
    ["a template argument concatenated with a variable", "await import(`openai` + kind);\n"],
    ["a template with a substitution", "await import(`pkg-${kind}`);\n"],
    ["a createRequire resolver", `const req = createRequire(import.meta.url);\nconst x = req("openai");\n`],
    ["a require.resolve call", `const p = require.resolve("openai");\n`],
    ["an import.meta.resolve call", `const p = import.meta.resolve("openai");\n`],
  ];
  for (const [label, source] of refused) {
    if (runtimeResolutionUses(source).length === 0) return `staging rules: a host with ${label} is not refused`;
  }
  const accepted: Array<[string, string]> = [
    ["a static literal import", `import { x } from "openai";\n`],
    ["a literal dynamic import", `const m = await import("openai");\n`],
    ["a literal require argument", `const m = require("openai");\n`],
    ["a substitution-free template import", "const m = await import(`openai`);\n"],
    ["an import.meta.url read", `const here = import.meta.url;\n`],
    ["a url and clock-shaped text", `const u = "https://example.com/v1";\nconst t = "12:30";\n`],
  ];
  for (const [label, source] of accepted) {
    const uses = runtimeResolutionUses(source);
    if (uses.length > 0) return `staging rules: a host with ${label} is refused as ${uses.join(", ")}`;
  }
  const dir = mkdtempSync(path.join(tmpdir(), "passquest-staging-rules-"));
  try {
    const host = path.join(dir, "durable-host.mjs");
    for (const [label, text] of [
      ["a Windows drive path", `// C:/Users/dev/AppData/Local/Temp/passquest-agent-entry-x1y2/entry.mjs\n`],
      ["a POSIX user home", `// /Users/dev/projects/checkout/agent/durable-host.mjs\n`],
      ["a Linux temp path", `// /tmp/passquest-agent-entry-x1y2/entry.mjs\n`],
    ] as const) {
      writeFileSync(host, text);
      let message = "";
      try {
        assertLeanAgentTree(dir);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      if (!message.includes("embeds the machine path")) {
        return `staging rules: a staged file with ${label} is not refused (${message === "" ? "no failure" : message})`;
      }
    }
    writeFileSync(host, `const u = "https://example.com/v1";\nconst t = "12:30";\n`);
    assertLeanAgentTree(dir);
    const notices = path.join(dir, NOTICES_FILE);
    writeFileSync(
      notices,
      "partial-json@0.1.7 / LICENSE\n" +
        "See /home/runner/LICENSE, C:/Users/runner/AppData/Local/x and /tmp/passquest-build/openai in the original.\n" +
        `The build read ${tmpdir()}/passquest-build/openai.\n`,
    );
    assertLeanAgentTree(dir);
    rmSync(notices, { force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const root = mkdtempSync(path.join(tmpdir(), "passquest-staging-wiring-"));
  try {
    const agentDir = path.join(root, AGENT_DIR);
    mkdirSync(agentDir, { recursive: true });
    const stage = path.join(root, "build", "stage");
    const stageFailure = async (): Promise<string> => {
      try {
        await stageAgent(root, stage);
        return "";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    writeFileSync(path.join(agentDir, "durable-host.mjs"), `const name = "no-such-package";\nawait import(name);\n`);
    let message = await stageFailure();
    if (!message.includes("resolves a module at run time")) {
      return `staging rules: stageAgent did not refuse a host that resolves a module at run time (${message === "" ? "no failure" : message})`;
    }
    writeFileSync(path.join(agentDir, "durable-host.mjs"), `// built from ${root}/agent/durable-host.mjs\n`);
    message = await stageFailure();
    if (!message.includes("embeds the machine path")) {
      return `staging rules: stageAgent did not refuse a copied host embedding the checkout root (${message === "" ? "no failure" : message})`;
    }
    writeFileSync(path.join(agentDir, "durable-host.mjs"), `const u = "https://example.com/v1";\n`);
    const staged = await stageAgent(root, stage);
    if (staged.hosts.length !== 1 || !staged.check.includes("is lean")) {
      return `staging rules: a clean host did not stage as one lean host (${staged.hosts.length} host(s): ${staged.check})`;
    }
    const pkg = path.join(agentDir, "node_modules", "fixture-pkg");
    mkdirSync(pkg, { recursive: true });
    const fixtureManifest = (license: string): string =>
      JSON.stringify({ name: "fixture-pkg", version: "1.2.3", type: "module", main: "index.js", license, author: "Fiction Author" });
    writeFileSync(path.join(pkg, "package.json"), fixtureManifest("MIT"));
    writeFileSync(path.join(pkg, "index.js"), "export const thing = 1;\n");
    writeFileSync(path.join(pkg, "LICENSE"), "The Fiction Licence, version 1.\n");
    writeFileSync(path.join(agentDir, "durable-host.mjs"), `import { thing } from "fixture-pkg";\nconsole.log(thing);\n`);
    const lock = (version: string): string =>
      `{\n  "lockfileVersion": 2,\n  "packages": {\n    "fixture-pkg": ["fixture-pkg@${version}", "", {}, "sha512-x"],\n  },\n}\n`;
    writeFileSync(path.join(root, LOCK_FILE), lock("1.0.0"));
    message = await stageFailure();
    if (!message.includes(LOCK_FILE) || !message.includes("fixture-pkg@1.2.3")) {
      return `staging rules: a bundle whose package the lock pins at another version is not refused as such (${message === "" ? "no failure" : message})`;
    }
    writeFileSync(path.join(root, LOCK_FILE), lock("1.2.3"));
    const bundled = await stageAgent(root, stage);
    const noticesText = readFileSync(path.join(stage, AGENT_DIR, NOTICES_FILE), "utf8");
    if (!noticesText.includes("fixture-pkg@1.2.3 / LICENSE") || !noticesText.includes("The Fiction Licence, version 1.")) {
      return `staging rules: the staged notices do not carry the inlined package's licence text (${JSON.stringify(noticesText.slice(0, 160))})`;
    }
    const inlined = bundled.notices.packages.map((entry) => entry.name).join(", ");
    if (inlined !== "fixture-pkg") return `staging rules: the staged tree reports the inlined packages as ${inlined === "" ? "none" : inlined}, want fixture-pkg`;
    writeFileSync(path.join(pkg, "package.json"), fixtureManifest("Apache-2.0"));
    rmSync(path.join(pkg, "LICENSE"), { force: true });
    message = await stageFailure();
    if (!message.includes("ships no licence file of its own")) {
      return `staging rules: a package with no licence file and no MIT declaration did not fail staging (${message === "" ? "no failure" : message})`;
    }
    writeFileSync(path.join(pkg, "package.json"), fixtureManifest("MIT"));
    writeFileSync(path.join(pkg, "LICENSE"), `Read from ${root}/node_modules/fixture-pkg in the original.\n`);
    message = await stageFailure();
    if (!message.includes(NOTICES_FILE) || !message.includes("embeds the machine path")) {
      return `staging rules: a staged notices file carrying the checkout root is not refused (${message === "" ? "no failure" : message})`;
    }
    return null;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function bundleEntryProblem(): string | null {
  const base = process.platform === "win32" ? "C:\\x" : "/x";
  const hostPath = path.join(base, AGENT_DIR, "durable-host.mjs");
  const pins = [
    {
      specifier: "@earendil-works/chord/context",
      path: path.join(base, AGENT_DIR, "node_modules", "@earendil-works", "chord", "context.js"),
    },
    { specifier: "openai", path: path.join(base, AGENT_DIR, "node_modules", "openai", "index.js") },
  ];
  const wanted = [
    "// Generated by the harness for staging: do not edit.",
    ...pins.map((pin, index) => {
      const target = JSON.stringify(pin.path.split(path.sep).join("/"));
      return `import * as pinned${index} from ${target}; // ${pin.specifier}`;
    }),
    `export const pinned = [${pins.map((_, index) => `pinned${index}`).join(", ")}];`,
    `import ${JSON.stringify(hostPath.split(path.sep).join("/"))};`,
  ];
  const lines = bundleEntrySource(hostPath, pins).trimEnd().split("\n");
  if (lines.length !== wanted.length) {
    return `the bundle entry has ${lines.length} line(s): ${JSON.stringify(lines)}, want ${JSON.stringify(wanted)}`;
  }
  for (const [index, line] of wanted.entries()) {
    if (lines[index] !== line) {
      return `the bundle entry line ${index + 1} is ${JSON.stringify(lines[index])}, want ${JSON.stringify(line)}`;
    }
  }
  return null;
}

export function noticesAssemblyProblem(): string | null {
  const base = process.platform === "win32" ? "C:\\fixture" : "/fixture";
  const root = (...parts: string[]): string => path.join(base, "node_modules", ...parts);
  const openai = root("openai");
  const vector = root("@scope", "vector");
  const manifest = (name: string, version: string, extra: Record<string, string>): string => JSON.stringify({ name, version, ...extra });
  const packages: BundlePackage[] = [
    { name: "openai", version: "7.19.0", root: openai },
    { name: "@scope/vector", version: "2.0.0", root: vector },
  ];
  const files: Record<string, string> = {
    [path.join(openai, "package.json")]: manifest("openai", "7.19.0", { license: "Apache-2.0", author: "OpenAI <support@openai.com>" }),
    [path.join(openai, "LICENSE")]: "Apache License\nVersion 2.0, January 2004\n",
    [path.join(openai, "NOTICE")]: "OpenAI\r\n",
    [path.join(openai, "src", "internal", "qs", "LICENSE.md")]: "BSD 3-Clause\nCopyright (c) 2014, Nathan LaFreniere\n",
    [path.join(openai, "_vendor", "partial-json-parser", "LICENSE")]: "MIT License\nCopyright (c) 2023 Promplate Dev Team\n",
    [path.join(openai, "node_modules", "dep", "LICENSE")]: "Dependency Licence\n",
    [path.join(vector, "package.json")]: manifest("@scope/vector", "2.0.0", { license: "MIT", author: "Vector Author" }),
    [path.join(vector, "THIRD_PARTY_NOTICES", "dep-LICENSE")]: "TypeBox\nMIT License\n",
  };
  const assembly = assembleNotices(packages, fixtureSource(files));
  const names = assembly.packages.map((pkg) => pkg.name).join(", ");
  if (names !== "@scope/vector, openai") return `the notices assembly orders the packages ${names}, want @scope/vector, openai`;
  if (assembly.texts.length !== 6) return `the notices assembly made ${assembly.texts.length} text(s), want 6: ${assembly.texts.map((notice) => notice.label).join("; ")}`;
  const [fallback, third, licence, notice, vendored, sourceLicence] = assembly.texts;
  if (!fallback.label.includes("@scope/vector@2.0.0") || !fallback.label.includes("SPDX")) {
    return `the SPDX fallback's header is ${JSON.stringify(fallback.label)}, want the package and SPDX named`;
  }
  if (!fallback.text.startsWith("MIT License") || !fallback.text.includes("Copyright (c) Vector Author")) {
    return `the SPDX fallback's text does not carry the author's copyright line: ${JSON.stringify(fallback.text.slice(0, 80))}`;
  }
  if (third.label !== "@scope/vector@2.0.0 / THIRD_PARTY_NOTICES/dep-LICENSE" || third.text !== "TypeBox\nMIT License\n") {
    return `the third-party notice is ${JSON.stringify(third.label)} ${JSON.stringify(third.text)}, want the slash-spelled label and the file's text`;
  }
  if (licence.label !== "openai@7.19.0 / LICENSE" || licence.text !== "Apache License\nVersion 2.0, January 2004\n") {
    return `the Apache text is ${JSON.stringify(licence.label)} ${JSON.stringify(licence.text)}`;
  }
  if (notice.label !== "openai@7.19.0 / NOTICE" || notice.text !== "OpenAI\n") {
    return `the CRLF notice is ${JSON.stringify(notice.label)} ${JSON.stringify(notice.text)}, want LF line endings`;
  }
  if (vendored.label !== "openai@7.19.0 / _vendor/partial-json-parser/LICENSE" || vendored.text !== "MIT License\nCopyright (c) 2023 Promplate Dev Team\n") {
    return `the vendored package's licence is ${JSON.stringify(vendored.label)} ${JSON.stringify(vendored.text)}, want the package-relative path`;
  }
  if (sourceLicence.label !== "openai@7.19.0 / src/internal/qs/LICENSE.md" || sourceLicence.text !== "BSD 3-Clause\nCopyright (c) 2014, Nathan LaFreniere\n") {
    return `the licence under the package's sources is ${JSON.stringify(sourceLicence.label)} ${JSON.stringify(sourceLicence.text)}, want the package-relative path`;
  }
  if (assembly.text.includes("Dependency Licence")) {
    return "the notices assembly carries the licence of a package installed inside another package's node_modules";
  }
  if (assembly.text.includes("\r")) return "the assembled text carries a carriage return";
  for (const [index, text] of [fallback, third, licence, notice, vendored, sourceLicence].entries()) {
    for (const part of [text.label, text.text]) {
      if (!assembly.text.includes(part)) return `the assembled text does not carry ${JSON.stringify(part)} (text ${index + 1})`;
    }
  }
  const order = [fallback.label, third.label, licence.label, notice.label, vendored.label, sourceLicence.label].map((label) => assembly.text.indexOf(label));
  if (!order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]))) {
    return `the assembled file's section order is ${order.join(", ")}, want the packages sorted and each package's own texts before its THIRD_PARTY_NOTICES`;
  }
  if (assembly.text.includes(base)) return `the assembled text carries the fixture's own directory ${base}`;

  const failure = (extra: Record<string, string>, pkg: BundlePackage): string => {
    try {
      assembleNotices([pkg], fixtureSource({ ...files, ...extra }));
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  const unknown = root("unknown");
  const unknownFiles = {
    [path.join(unknown, "package.json")]: manifest("unknown", "1.0.0", { license: "Apache-2.0", author: "Someone" }),
  };
  let message = failure(unknownFiles, { name: "unknown", version: "1.0.0", root: unknown });
  if (!message.includes("ships no licence file of its own")) {
    return `a package with no licence file and no MIT declaration is not refused (${message === "" ? "no failure" : message})`;
  }
  const authorless = root("authorless");
  const authorlessFiles = {
    [path.join(authorless, "package.json")]: manifest("authorless", "1.0.0", { license: "MIT" }),
  };
  message = failure(authorlessFiles, { name: "authorless", version: "1.0.0", root: authorless });
  if (!message.includes("names no author")) {
    return `a package with no licence file and no author is not refused (${message === "" ? "no failure" : message})`;
  }
  const dollar = root("dollar");
  const dollarFiles = {
    [path.join(dollar, "package.json")]: manifest("dollar", "1.0.0", { license: "MIT", author: "Dollar $& Author $1" }),
  };
  const dollarText = assembleNotices([{ name: "dollar", version: "1.0.0", root: dollar }], fixtureSource(dollarFiles)).text;
  if (!dollarText.includes("Copyright (c) Dollar $& Author $1")) {
    return `the SPDX fallback does not carry an author's $& and $1 verbatim: ${JSON.stringify(dollarText.split("\n").slice(0, 4))}`;
  }
  if (dollarText.includes("<holder>")) {
    return "the SPDX fallback left its <holder> placeholder in place for an author carrying $&";
  }
  message = failure({ [path.join(openai, "package.json")]: manifest("openai", "6.0.0", { license: "Apache-2.0" }) }, packages[0]);
  if (!message.includes("disagree")) {
    return `a manifest disagreeing with the metafile is not refused (${message === "" ? "no failure" : message})`;
  }
  const nestedThird = assembleNotices([packages[1]!], fixtureSource({ ...files, [path.join(vector, "THIRD_PARTY_NOTICES", "sub", "x-LICENSE")]: "x\n" }));
  const nestedLabel = "@scope/vector@2.0.0 / THIRD_PARTY_NOTICES/sub/x-LICENSE";
  if (!nestedThird.texts.some((notice) => notice.label === nestedLabel && notice.text === "x\n")) {
    return `a notice under a THIRD_PARTY_NOTICES subdirectory does not travel: ${nestedThird.texts.map((notice) => notice.label).join("; ")}`;
  }
  const nested = root("nested-only");
  const nestedFiles = {
    [path.join(nested, "package.json")]: manifest("nested-only", "1.0.0", { license: "Apache-2.0", author: "Someone" }),
    [path.join(nested, "dist", "vendor", "dep", "LICENSE")]: "Vendored Terms\n",
  };
  let nestedLabels = "";
  try {
    nestedLabels = assembleNotices([{ name: "nested-only", version: "1.0.0", root: nested }], fixtureSource(nestedFiles))
      .texts.map((notice) => notice.label)
      .join("; ");
  } catch (error) {
    nestedLabels = error instanceof Error ? error.message : String(error);
  }
  if (nestedLabels !== "nested-only@1.0.0 / dist/vendor/dep/LICENSE") {
    return `a package whose only licence file sits in a nested directory is not assembled from it: ${nestedLabels}`;
  }
  return null;
}

export function licenceNamesProblem(): string | null {
  const base = process.platform === "win32" ? "C:\\names" : "/names";
  const pkg = path.join(base, "node_modules", "named");
  const files: Record<string, string> = {
    [path.join(pkg, "package.json")]: JSON.stringify({ name: "named", version: "1.0.0", license: "Apache-2.0" }),
    [path.join(pkg, "MIT-LICENSE")]: "MIT-LICENSE\n",
    [path.join(pkg, "THIRD-PARTY-NOTICES.txt")]: "THIRD-PARTY-NOTICES.txt\n",
    [path.join(pkg, "ThirdPartyNotices.txt")]: "ThirdPartyNotices.txt\n",
    [path.join(pkg, "COPYING")]: "COPYING\n",
    [path.join(pkg, "licenses", "MIT.txt")]: "A file under a licence directory\n",
    [path.join(pkg, "THIRD_PARTY_NOTICES", "sub", "x-LICENSE")]: "A licence under a notices subdirectory\n",
    [path.join(pkg, "THIRD_PARTY_NOTICES", "sub", "upstream-terms.txt")]: "Terms under a notices subdirectory\n",
    [path.join(pkg, "license-checker.js")]: "const licence = 1;\n",
    [path.join(pkg, "notices.json")]: "{}\n",
    [path.join(pkg, "licenses", "index.js")]: "export const licences = [];\n",
    [path.join(pkg, "src", "index.js")]: "export const x = 1;\n",
  };
  const assembly = assembleNotices([{ name: "named", version: "1.0.0", root: pkg }], fixtureSource(files));
  const carried = [
    "named@1.0.0 / COPYING",
    "named@1.0.0 / MIT-LICENSE",
    "named@1.0.0 / THIRD-PARTY-NOTICES.txt",
    "named@1.0.0 / THIRD_PARTY_NOTICES/sub/upstream-terms.txt",
    "named@1.0.0 / THIRD_PARTY_NOTICES/sub/x-LICENSE",
    "named@1.0.0 / ThirdPartyNotices.txt",
    "named@1.0.0 / licenses/MIT.txt",
  ].join("; ");
  const labels = assembly.texts.map((notice) => notice.label).join("; ");
  if (labels !== carried) {
    return `the licence-name rule carries ${labels}, want ${carried}`;
  }
  for (const skipped of ["license-checker.js", "notices.json", "licenses/index.js", "src/index.js"]) {
    if (assembly.text.includes(skipped)) return `the licence-name rule carries ${skipped}, which is source code, not a notice`;
  }
  if (assembly.texts.some((notice) => notice.label.includes("SPDX"))) {
    return "the licence-name rule falls back to the SPDX text for a package that carries licence texts";
  }
  return null;
}

export function noticeSourceProblem(): string | null {
  const dir = mkdtempSync(path.join(tmpdir(), "passquest-notice-source-"));
  try {
    const file = path.join(dir, "plain.txt");
    writeFileSync(file, "text\n");
    const source = noticeSource();
    const real: Array<[string, unknown, unknown]> = [
      ["a regular file", source.read(file), "text\n"],
      ["a directory read as a file", source.read(dir), undefined],
      ["a path that is not there", source.read(path.join(dir, "absent")), undefined],
      ["a path under a file", source.read(path.join(file, "child")), undefined],
      ["a directory's names", source.list(dir), ["plain.txt"]],
      ["a file listed as a directory", source.list(file), []],
      ["a directory that is not there", source.list(path.join(dir, "absent")), []],
      ["a path under a file", source.list(path.join(file, "child")), []],
    ];
    for (const [what, got, want] of real) {
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        return `the licence source reads ${what} as ${JSON.stringify(got)}, want ${JSON.stringify(want)}`;
      }
    }
    const failure = (code: string): Error => Object.assign(new Error(`${code}: injected`), { code });
    const lstatFails = (code: string): NoticeFs => ({
      lstat: () => {
        throw failure(code);
      },
      readFile: () => "",
      readdir: () => [],
    });
    const readFails = (code: string): NoticeFs => ({
      lstat: () => ({ isFile: () => true, isSymbolicLink: () => false, isDirectory: () => false }),
      readFile: () => {
        throw failure(code);
      },
      readdir: () => [],
    });
    const readdirFails = (code: string): NoticeFs => ({
      lstat: () => ({ isFile: () => false, isSymbolicLink: () => false, isDirectory: () => true }),
      readFile: () => "",
      readdir: () => {
        throw failure(code);
      },
    });
    for (const code of ["EACCES", "EPERM", "EBUSY", "ELOOP", "ENAMETOOLONG", "EISDIR"]) {
      const calls: Array<[string, () => unknown, string]> = [
        [`a read whose lstat fails with ${code}`, () => noticeSource(lstatFails(code)).read(file), file],
        [`a read whose readFile fails with ${code}`, () => noticeSource(readFails(code)).read(file), file],
        [`a listing whose lstat fails with ${code}`, () => noticeSource(lstatFails(code)).list(dir), dir],
        [`a listing whose readdir fails with ${code}`, () => noticeSource(readdirFails(code)).list(dir), dir],
      ];
      for (const [what, call, at] of calls) {
        let message = "";
        try {
          call();
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        if (message === "") return `the licence source reads ${what} as absent; it must fail the run instead`;
        if (!message.includes(code) || !message.includes(at)) {
          return `the licence source's failure for ${what} does not name the path and the error: ${message}`;
        }
      }
    }
    if (noticeSource(lstatFails("ENOENT")).read(file) !== undefined) return "an injected ENOENT on a read is not absent";
    if (noticeSource(lstatFails("ENOTDIR")).read(file) !== undefined) return "an injected ENOTDIR on a read is not absent";
    if (noticeSource(readFails("ENOENT")).read(file) !== undefined) return "an injected ENOENT from a file read is not absent";
    if (noticeSource(lstatFails("ENOENT")).list(dir).length !== 0) return "an injected ENOENT on a listing is not absent";
    if (noticeSource(lstatFails("ENOTDIR")).list(dir).length !== 0) return "an injected ENOTDIR on a listing is not absent";
    if (noticeSource(readdirFails("ENOENT")).list(dir).length !== 0) return "an injected ENOENT from a directory listing is not absent";
    const link: NoticeFs = {
      lstat: () => ({ isFile: () => false, isSymbolicLink: () => true, isDirectory: () => false }),
      readFile: () => "",
      readdir: () => [],
    };
    if (noticeSource(link).read(file) !== undefined) return "a symlink reads as a regular file";
    let refusal = "";
    try {
      noticeSource(link).list(file);
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    }
    if (!refusal.includes("is a symlink")) return `a symlink directory is not refused by name: ${refusal === "" ? "no failure" : refusal}`;
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function bundleLockProblem(): string | null {
  const locked = lockedVersions(`{
  "lockfileVersion": 2,
  "packages": {
    "openai": ["openai@7.19.0", "", {}, "sha512-x"],
    "@scope/dup": ["@scope/dup@1.0.0", "", {}, "sha512-x"],
    "parent/@scope/dup": ["@scope/dup@2.0.0", "", {}, "sha512-x"],
  },
}
`);
  const versions = (name: string): string => (locked.get(name) ?? []).join(", ");
  if (versions("openai") !== "7.19.0" || versions("@scope/dup") !== "1.0.0, 2.0.0") {
    return `the text lockfile reads openai as [${versions("openai")}] and @scope/dup as [${versions("@scope/dup")}], want 7.19.0 and 1.0.0, 2.0.0`;
  }
  const pkg = (name: string, version: string): BundlePackage => ({ name, version, root: "" });
  if (lockProblems([pkg("openai", "7.19.0"), pkg("@scope/dup", "2.0.0")], locked).length > 0) {
    return `the lock check reports ${lockProblems([pkg("openai", "7.19.0"), pkg("@scope/dup", "2.0.0")], locked).join("; ")} for packages the lock pins`;
  }
  const problems = lockProblems([pkg("openai", "6.0.0"), pkg("absent", "1.0.0")], locked).join("; ");
  if (!problems.includes("pins openai at 7.19.0")) return `the lock check does not report the version mismatch: ${problems === "" ? "no problem" : problems}`;
  if (!problems.includes("names no such package")) return `the lock check does not report a package the lock does not pin: ${problems}`;
  let message = "";
  try {
    lockedVersions('{"packages": {"bad": ["not a resolution"]}}');
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (!message.includes("not a resolved package@version")) {
    return `an unreadable lock entry is not refused (${message === "" ? "no failure" : message})`;
  }
  const root = path.resolve(import.meta.dir, "..", "..", "..");
  const committed = lockedVersions(readFileSync(path.resolve(root, LOCK_FILE), "utf8"));
  const raw: unknown = JSON.parse(readFileSync(path.resolve(root, AGENT_DIR, "package.json"), "utf8"));
  const fields: object = raw !== null && typeof raw === "object" ? raw : {};
  const declared = "dependencies" in fields && fields.dependencies !== null && typeof fields.dependencies === "object" ? Object.keys(fields.dependencies) : [];
  if (declared.length === 0) return `agent/package.json names no dependencies to check against ${LOCK_FILE}`;
  const missing = declared.filter((name) => !committed.has(name));
  if (missing.length > 0) return `the committed ${LOCK_FILE} pins no ${missing.join(", ")}`;
  return null;
}

export function bundlePackagesProblem(): string | null {
  const dir = mkdtempSync(path.join(tmpdir(), "passquest-bundle-packages-"));
  try {
    const metafile = path.join(dir, "durable-host.json");
    const read = (text: string): { packages: BundlePackage[]; message: string } => {
      writeFileSync(metafile, text);
      try {
        return { packages: bundlePackages(metafile, dir), message: "" };
      } catch (error) {
        return { packages: [], message: error instanceof Error ? error.message : String(error) };
      }
    };
    const manifest = (body: string): void => {
      const pkg = path.join(dir, "node_modules", "fixture-pkg");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(path.join(pkg, "package.json"), body);
    };
    manifest('{"name": "fixture-pkg", "version": "1.2.3"}\n');
    const good = read(JSON.stringify({ inputs: { "node_modules/fixture-pkg/index.mjs": {}, "agent/durable-host.mjs": {} } }));
    const [only] = good.packages;
    const root = path.join(dir, "node_modules", "fixture-pkg");
    if (
      good.message !== "" ||
      good.packages.length !== 1 ||
      only === undefined ||
      only.name !== "fixture-pkg" ||
      only.version !== "1.2.3" ||
      only.root !== root
    ) {
      return `the metafile's package is read as ${JSON.stringify(good.packages)} (${good.message}), want fixture-pkg@1.2.3 at its own directory`;
    }
    const refusals: Array<[string, string, string]> = [
      ["a metafile that is not JSON", "not json at all\n", "cannot be read as the bundle's metafile"],
      ["a metafile that names no inputs", '{"outputs": {}}\n', "names no inputs"],
      ["an input inside node_modules with no package name", JSON.stringify({ inputs: { "node_modules/": {} } }), "names no package"],
      ["an input whose package.json declares another package", JSON.stringify({ inputs: { "node_modules/claimed/index.mjs": {} } }), "does not sit in the package it claims"],
      ["an input whose package the tree does not carry", JSON.stringify({ inputs: { "node_modules/absent/index.mjs": {} } }), "a bundle inlined a package the tree does not carry"],
    ];
    const claimed = path.join(dir, "node_modules", "claimed");
    mkdirSync(claimed, { recursive: true });
    writeFileSync(path.join(claimed, "package.json"), '{"name": "other", "version": "1.0.0"}\n');
    const withoutName = path.join(dir, "node_modules", "nameless");
    mkdirSync(withoutName, { recursive: true });
    writeFileSync(path.join(withoutName, "package.json"), "{}\n");
    refusals.push(["an input whose package.json declares no name and version", JSON.stringify({ inputs: { "node_modules/nameless/index.mjs": {} } }), "declares no name and version"]);
    for (const [what, text, expected] of refusals) {
      const { message } = read(text);
      if (message === "") return `the bundle's packages accept ${what}`;
      if (!message.includes(expected)) return `the refusal of ${what} does not say ${JSON.stringify(expected)}: ${message}`;
    }
    if (process.platform === "win32") {
      const drive = dir.slice(0, 2);
      const tail = `${drive}/${dir.slice(2).split(path.sep).join("/")}`;
      const crossDrive = read(JSON.stringify({ inputs: { [`${"../".repeat(20)}${tail}/node_modules/fixture-pkg/index.mjs`]: {} } }));
      if (crossDrive.message !== "" || crossDrive.packages.length !== 1 || crossDrive.packages[0]?.root !== root) {
        return `a bun metafile key crossing drives is not read back to its package: ${crossDrive.message || JSON.stringify(crossDrive.packages)}`;
      }
      const absentTail = read(JSON.stringify({ inputs: { [`${"../".repeat(20)}${drive}/no-such-tree/node_modules/fixture-pkg/index.mjs`]: {} } }));
      if (!absentTail.message.includes("a bundle inlined a package the tree does not carry")) {
        return `a drive-qualified key naming no file is not refused as missing: ${absentTail.message || "it was accepted"}`;
      }
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function inlinedSetProblem(): string | null {
  const pkg = (name: string, version: string): BundlePackage => ({ name, version, root: "" });
  const specifiers = ["openai", "@earendil-works/chord/context"];
  const empty = emptyInlinedSetProblem("durable-host.mjs", specifiers, []);
  if (empty === undefined || !empty.includes("durable-host.mjs") || !empty.includes("inlined no package")) {
    return `a bundled host that inlined no package of the two it names is accepted (${empty ?? "no problem"})`;
  }
  for (const specifier of specifiers) {
    if (!empty.includes(JSON.stringify(specifier))) return `the empty-set refusal does not name ${JSON.stringify(specifier)}: ${empty}`;
  }
  if (emptyInlinedSetProblem("durable-host.mjs", ["openai"], [pkg("openai", "7.19.0")]) !== undefined) {
    return "a bundle that inlined the package its host names is refused by the empty-set guard";
  }
  if (emptyInlinedSetProblem("helper-host.mjs", ["./helper.mjs", "#internal", "file:./x.mjs", "C:/x.mjs"], []) !== undefined) {
    return "a host that names only files is refused by the empty-set guard";
  }
  return null;
}

export function noticesContentsProblem(): string | null {
  const dir = mkdtempSync(path.join(tmpdir(), "passquest-notices-contents-"));
  try {
    const file = path.join(dir, NOTICES_FILE);
    const required: StagedNotices = {
      packages: [{ name: "openai", version: "7.19.0" }],
      texts: [{ label: "openai@7.19.0 / LICENSE", text: "Apache License\nVersion 2.0, January 2004\n" }],
    };
    const notice = required.texts[0];
    const missing = noticesProblems(file, required).join("; ");
    if (!missing.includes("is missing")) return `the notices check accepts a missing ${NOTICES_FILE}: ${missing === "" ? "no problem" : missing}`;
    writeFileSync(file, ["Third-party notices", "", SECTION_RULE, notice.label, SECTION_RULE, notice.text].join("\n"));
    const clean = noticesProblems(file, required).join("; ");
    if (clean !== "") return `the notices check reports ${clean} for a file that carries the header and the text`;
    writeFileSync(file, `${notice.label}\n`);
    const lost = noticesProblems(file, required).join("; ");
    if (!lost.includes(`does not carry the text of ${notice.label}`)) {
      return `a file that kept the header but lost the text is not reported: ${lost === "" ? "no problem" : lost}`;
    }
    const [twinFirst, twinSecond] = TWIN_NOTICES.required.texts;
    if (twinFirst === undefined || twinSecond === undefined || twinFirst.text !== twinSecond.text) {
      return "the twin fixture's two sections do not share one body, so the case below proves nothing";
    }
    writeFileSync(file, TWIN_NOTICES.whole);
    const twins = noticesProblems(file, TWIN_NOTICES.required).join("; ");
    if (twins !== "") return `the notices check reports ${twins} for a file carrying both twin sections whole`;
    writeFileSync(file, TWIN_NOTICES.oneBodyShort);
    const short = noticesProblems(file, TWIN_NOTICES.required).join("; ");
    if (!short.includes(`does not carry the text of ${twinFirst.label}`)) {
      return `a section whose body was deleted while an identical body stayed is not reported: ${short === "" ? "no problem" : short}`;
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
