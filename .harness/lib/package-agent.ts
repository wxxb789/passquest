import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assembleNotices } from "./notices.ts";
import type { BundlePackage, NoticeSource, StagedNotices } from "./notices.ts";
import { run } from "./process.ts";

/** The staged agent directory: the host bundles, the copied hosts, and the third-party notices file. */
export const AGENT_DIR = "agent";

/** The committed lock, from the checkout root: every package a bundle inlines must be one of its resolutions. */
export const LOCK_FILE = "bun.lock";

/** The one non-host file the staged agent tree may carry: the assembled third-party notices. */
export const NOTICES_FILE = "THIRD-PARTY-NOTICES.txt";

/** The one host that carries packages; the staged-runtime probe runs it, and the AppImage carries it. */
export const DURABLE_HOST = "durable-host.mjs";

/** Where a bundle's metafile is kept: beside the staged tree, so nothing that copies the tree can carry it. */
const BUNDLE_DIR = "bundles";

/**
 * Where downloaded archives and bundle metafiles are cached, so a re-run does not download again.
 * Sits beside the staged tree, not inside it, so nothing that copies the staged tree can carry it.
 */
const CACHE_DIR = "build/package-cache";

/** Where a build's downloaded archives are cached, so a re-run does not download again. */
export function cacheDir(root: string): string {
  return path.join(root, CACHE_DIR);
}

export interface StagedHost {
  host: string;
  bundled: boolean;
  bytes: number;
  specifiers: string[];
}

export interface StagedAgentTree {
  hosts: StagedHost[];
  notices: StagedNotices;
  check: string;
}

export interface HostBundle {
  file: string;
  bytes: number;
  specifiers: string[];
  packages: BundlePackage[];
}

/**
 * Stages every `agent/*.mjs` host into `<dir>/agent`: a host that names a
 * package is bundled (bundleHost), and every other host is copied
 * byte-identically. A host resolving a module at run time fails here
 * (runtimeResolutionUses). Assembles third-party notices and proves the tree
 * lean (assertLeanAgentTree) before returning.
 */
export async function stageAgent(root: string, dir: string): Promise<StagedAgentTree> {
  const source = path.join(root, AGENT_DIR);
  const outDir = path.join(dir, AGENT_DIR);
  mkdirSync(outDir, { recursive: true });
  const metafiles = path.join(cacheDir(root), BUNDLE_DIR);
  rmSync(metafiles, { recursive: true, force: true });
  const hosts: StagedHost[] = [];
  const inlined = new Map<string, BundlePackage>();
  for (const host of readdirSync(source).filter((name) => name.endsWith(".mjs")).sort()) {
    const from = path.join(source, host);
    const to = path.join(outDir, host);
    const text = readFileSync(from, "utf8");
    const runtime = runtimeResolutionUses(text);
    if (runtime.length > 0) {
      throw new Error(
        `${AGENT_DIR}/${host}: ${runtime.join(", ")} resolves a module at run time, where staging cannot see it; a host must name its packages as string literals (a package carries no node_modules to resolve them from)`,
      );
    }
    const specifiers = hostSpecifiers(text);
    if (specifiers.length === 0) {
      copyFileSync(from, to);
      hosts.push({ host, bundled: false, bytes: statSync(to).size, specifiers: [] });
      continue;
    }
    const bundle = await bundleHost(root, host, outDir, { metafile: path.join(metafiles, `${host}.json`) });
    hosts.push({ host, bundled: true, bytes: bundle.bytes, specifiers: bundle.specifiers });
    for (const pkg of bundle.packages) inlined.set(`${pkg.name}@${pkg.version}`, pkg);
  }
  const assembly = assembleNotices([...inlined.values()], noticeSource());
  writeFileSync(path.join(outDir, NOTICES_FILE), assembly.text);
  return {
    hosts,
    notices: { packages: assembly.packages, texts: assembly.texts },
    check: assertLeanAgentTree(outDir, { root }),
  };
}

/**
 * Builds one host into `outDir/<host>` as a single self-contained ESM file for
 * the pinned Node runtime via bundleEntrySource. Runs twice to verify
 * byte-reproducibility and proves every inlined package against bun.lock.
 */
export async function bundleHost(
  root: string,
  host: string,
  outDir: string,
  options: { metafile: string },
): Promise<HostBundle> {
  const agentDir = path.join(root, AGENT_DIR);
  const source = path.join(agentDir, host);
  const specifiers = hostSpecifiers(readFileSync(source, "utf8"));
  if (specifiers.length === 0) throw new Error(`${host} names no package specifier; it is staged as a copy, not a bundle`);
  const pins = specifiers.map((specifier) => {
    try {
      return { specifier, path: Bun.resolveSync(specifier, agentDir) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${host}: cannot resolve the specifier ${JSON.stringify(specifier)} from ${AGENT_DIR}/: ${reason}`);
    }
  });
  const file = path.join(outDir, host);
  // Entry sits beside metafile (inside checkout) so bun's per-module comment stays relative, avoiding Windows cross-drive machine paths.
  const entry = path.join(path.dirname(options.metafile), `${host}.entry.mjs`);
  mkdirSync(path.dirname(options.metafile), { recursive: true });
  writeFileSync(entry, bundleEntrySource(source, pins));
  // `--outfile`, never `--outdir` (renames .mjs -> .js); `--metafile=` must be inline on bun 1.4.5.
  const build = async (): Promise<void> => {
    const result = await run(
      process.execPath,
      ["build", entry, "--target=node", "--format=esm", `--outfile=${file}`, `--metafile=${options.metafile}`],
      { cwd: agentDir },
    );
    if (result.code !== 0) throw new Error(`bun build ${host} exited ${result.code}: ${result.stdout}${result.stderr}`);
    if (!existsSync(file)) throw new Error(`bun build ${host} wrote no ${file}`);
  };
  await build();
  const first = readFileSync(file);
  await build();
  const second = readFileSync(file);
  if (!first.equals(second)) {
    throw new Error(
      `bun build ${host} is not reproducible: one source built twice differs (${first.length} vs ${second.length} bytes); something that varies between runs would ship in every package`,
    );
  }
  const packages = bundlePackages(options.metafile, agentDir);
  const empty = emptyInlinedSetProblem(host, specifiers, packages);
  if (empty !== undefined) throw new Error(empty);
  const lock = path.join(root, LOCK_FILE);
  let lockText: string;
  try {
    lockText = readFileSync(lock, "utf8");
  } catch (error) {
    throw new Error(`${host}: cannot read ${LOCK_FILE}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const problems = lockProblems(packages, lockedVersions(lockText));
  if (problems.length > 0) {
    throw new Error(`${host}: the bundle does not match ${LOCK_FILE}: ${problems.join("; ")}`);
  }
  return { file, bytes: second.length, specifiers, packages };
}

/** Extracts every inlined node_modules package from a bun metafile and verifies each package.json on disk. */
export function bundlePackages(metafile: string, cwd: string): BundlePackage[] {
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(metafile, "utf8"));
  } catch (error) {
    throw new Error(`${metafile} cannot be read as the bundle's metafile: ${error instanceof Error ? error.message : String(error)}`);
  }
  const inputs = document !== null && typeof document === "object" && "inputs" in document ? document.inputs : undefined;
  if (inputs === null || typeof inputs !== "object") throw new Error(`${metafile} names no inputs; bun writes one per module it inlined`);
  const packages = new Map<string, BundlePackage>();
  for (const key of Object.keys(inputs)) {
    const file = metafileInputFile(cwd, key);
    const parts = file.split(path.sep);
    const at = parts.lastIndexOf("node_modules");
    if (at === -1) continue;
    const rest = parts.slice(at + 1);
    const name = rest.length === 0 ? "" : rest[0].startsWith("@") ? rest.slice(0, 2).join("/") : rest[0];
    if (name === "") throw new Error(`${metafile}: the input ${key} sits inside a node_modules directory but names no package`);
    const root = path.join(parts.slice(0, at + 1).join(path.sep), name);
    const manifest = packageManifest(root);
    if (manifest.name !== name) {
      throw new Error(`${root}/package.json declares ${JSON.stringify(manifest.name)}, want ${JSON.stringify(name)}; the input ${key} does not sit in the package it claims`);
    }
    packages.set(`${manifest.name}@${manifest.version}`, { name: manifest.name, version: manifest.version, root });
  }
  return [...packages.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

// Bun writes a module reached through a junction onto another drive as `..\..\D:/path`;
// path.resolve folds that into `C:\D:\...`, so the drive-qualified tail is the real file.
function metafileInputFile(cwd: string, key: string): string {
  const resolved = path.resolve(cwd, key);
  if (existsSync(resolved)) return resolved;
  const drive = /[A-Za-z]:[\\/]/.exec(key);
  if (drive === null) return resolved;
  const tail = path.resolve(key.slice(drive.index));
  return existsSync(path.dirname(tail)) ? tail : resolved;
}

function namesPackage(specifier: string): boolean {
  return !/^(?:[.#/\\]|file:|[A-Za-z]:[\\/])/.test(specifier);
}

/** Fails if a bundled host names a package specifier but the metafile recorded zero node_modules packages. */
export function emptyInlinedSetProblem(
  host: string,
  specifiers: readonly string[],
  packages: readonly BundlePackage[],
): string | undefined {
  const named = specifiers.filter(namesPackage);
  if (named.length === 0 || packages.length > 0) return undefined;
  return `${host}: names the package specifier(s) ${named.map((specifier) => JSON.stringify(specifier)).join(", ")} but the bundle inlined no package; the metafile names no node_modules input, so the ${LOCK_FILE} check and the notices assembly would both pass over an empty set`;
}

function packageManifest(root: string): { name: string; version: string } {
  const file = path.join(root, "package.json");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`${file} cannot be read: ${error instanceof Error ? error.message : String(error)}; a bundle inlined a package the tree does not carry`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fields: object = manifest !== null && typeof manifest === "object" ? manifest : {};
  const name = "name" in fields && typeof fields.name === "string" ? fields.name : "";
  const version = "version" in fields && typeof fields.version === "string" ? fields.version : "";
  if (name === "" || version === "") {
    throw new Error(`${file} declares no name and version (${JSON.stringify(name) || "no name"}@${JSON.stringify(version) || "no version"})`);
  }
  return { name, version };
}

/** Parses bun.lock (JSON5) into a map of package name -> pinned version list. */
export function lockedVersions(lockText: string): Map<string, string[]> {
  let lock: unknown;
  try {
    lock = Bun.JSON5.parse(lockText);
  } catch (error) {
    throw new Error(`${LOCK_FILE} cannot be read as bun's text lockfile: ${error instanceof Error ? error.message : String(error)}`);
  }
  const packages = lock !== null && typeof lock === "object" && "packages" in lock ? lock.packages : undefined;
  if (packages === null || typeof packages !== "object") throw new Error(`${LOCK_FILE} holds no packages section; the lock check cannot read it`);
  const versions = new Map<string, string[]>();
  for (const [key, entry] of Object.entries(packages)) {
    const resolution = Array.isArray(entry) && typeof entry[0] === "string" ? entry[0] : "";
    const at = resolution.lastIndexOf("@");
    if (at <= 0 || at === resolution.length - 1) {
      throw new Error(`${LOCK_FILE}: the entry ${JSON.stringify(key)} is ${JSON.stringify(resolution)}, not a resolved package@version`);
    }
    const name = resolution.slice(0, at);
    const version = resolution.slice(at + 1);
    const list = versions.get(name) ?? [];
    if (!list.includes(version)) list.push(version);
    versions.set(name, list);
  }
  return versions;
}

/** Returns one problem per inlined package whose name/version is not pinned by bun.lock. */
export function lockProblems(packages: readonly BundlePackage[], locked: ReadonlyMap<string, readonly string[]>): string[] {
  const problems: string[] = [];
  for (const pkg of packages) {
    const versions = locked.get(pkg.name);
    if (versions === undefined) {
      problems.push(
        `${pkg.name}@${pkg.version}: ${LOCK_FILE} names no such package; the checkout's node_modules resolved it, so the bundle would ship a package the committed lock does not pin`,
      );
      continue;
    }
    if (!versions.includes(pkg.version)) {
      problems.push(`${pkg.name}@${pkg.version}: ${LOCK_FILE} pins ${pkg.name} at ${versions.join(", ")}`);
    }
  }
  return problems;
}

interface NoticePathStats {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

export interface NoticeFs {
  lstat(file: string): NoticePathStats;
  readFile(file: string): string;
  readdir(dir: string): string[];
}

const FILE_SYSTEM: NoticeFs = {
  lstat: (file) => lstatSync(file),
  readFile: (file) => readFileSync(file, "utf8"),
  readdir: (dir) => readdirSync(dir),
};

function pathAbsent(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const code = error.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function unreadable(file: string, operation: "read" | "listed", error: unknown): Error {
  return new Error(
    `${file} cannot be ${operation} (${error instanceof Error ? error.message : String(error)}); the licence search fails here rather than report the package's licence texts complete`,
  );
}

/**
 * Fail-closed filesystem NoticeSource: only ENOENT/ENOTDIR count as absent;
 * symlinks are never followed and directory symlinks throw.
 */
export function noticeSource(fs: NoticeFs = FILE_SYSTEM): NoticeSource {
  return {
    read: (file) => {
      let stats: NoticePathStats;
      try {
        stats = fs.lstat(file);
      } catch (error) {
        if (pathAbsent(error)) return undefined;
        throw unreadable(file, "read", error);
      }
      if (!stats.isFile()) return undefined;
      try {
        return fs.readFile(file);
      } catch (error) {
        if (pathAbsent(error)) return undefined;
        throw unreadable(file, "read", error);
      }
    },
    list: (dir) => {
      let stats: NoticePathStats;
      try {
        stats = fs.lstat(dir);
      } catch (error) {
        if (pathAbsent(error)) return [];
        throw unreadable(dir, "listed", error);
      }
      if (stats.isSymbolicLink()) throw new Error(`${dir} is a symlink; the licence search reads a package's own files, and a link can leave the package`);
      if (!stats.isDirectory()) return [];
      try {
        return fs.readdir(dir).sort();
      } catch (error) {
        if (pathAbsent(error)) return [];
        throw unreadable(dir, "listed", error);
      }
    },
  };
}

/**
 * Generates the bundle entry pinning each specifier in an exported `pinned`
 * array before importing the host, preventing bun's sideEffects pruning from
 * dropping module initialization blocks.
 */
export function bundleEntrySource(hostPath: string, pins: readonly { specifier: string; path: string }[]): string {
  const specifierOf = (target: string): string => target.split(path.sep).join("/");
  const imports = pins.map((pin, index) => `import * as pinned${index} from ${JSON.stringify(specifierOf(pin.path))}; // ${pin.specifier}`);
  const held = pins.map((_, index) => `pinned${index}`).join(", ");
  return [
    "// Generated by the harness for staging: do not edit.",
    ...imports,
    `export const pinned = [${held}];`,
    `import ${JSON.stringify(specifierOf(hostPath))};`,
    "",
  ].join("\n");
}

function hostSpecifiers(source: string): string[] {
  // bun's transpiler refuses the hosts' `#!/usr/bin/env node` line.
  const text = source.replace(/^#!.*(\r?\n|$)/, "");
  const scanner = new Bun.Transpiler({ loader: "js" });
  const named = scanner.scanImports(text).map((entry) => entry.path);
  return [...new Set(named)].filter((specifier) => !specifier.startsWith("node:"));
}

/** Reports non-literal import()/require() calls and runtime resolver APIs staging cannot statically bundle. */
export function runtimeResolutionUses(source: string): string[] {
  const text = source.replace(/^#!.*(\r?\n|$)/, "");
  const site = (match: RegExpExecArray): string => {
    const rest = text.slice(match.index + match[0].length);
    const close = rest.indexOf(")");
    const argument = (close === -1 ? rest.slice(0, 32) : rest.slice(0, close)).replace(/\s+/g, " ").trim();
    return `${match[0].replace(/\s+/g, "")}${argument})`;
  };
  const uses: string[] = [];
  for (const match of text.matchAll(/\b(?:import|require)\s*\(/g)) {
    const rest = text.slice(match.index + match[0].length);
    if (literalArgument(rest)) continue;
    uses.push(site(match));
  }
  for (const match of text.matchAll(/\bcreateRequire\s*\(|\brequire\s*\.\s*resolve\s*\(|\bimport\s*\.\s*meta\s*\.\s*resolve\s*\(/g)) {
    uses.push(site(match));
  }
  return uses;
}

function literalArgument(rest: string): boolean {
  const argument = rest.replace(/^\s*/, "");
  const quote = argument[0];
  if (quote !== `"` && quote !== `'` && quote !== "`") return false;
  let at = 1;
  for (; at < argument.length; at++) {
    const char = argument[at];
    if (char === "\\") {
      at++;
      continue;
    }
    if (char === quote) break;
    if (quote === "`" && char === "$" && argument[at + 1] === "{") return false;
  }
  if (at >= argument.length) return false;
  return /^\s*[),]/.test(argument.slice(at + 1));
}

/**
 * Verifies the staged/installed agent tree holds only host scripts and
 * THIRD-PARTY-NOTICES.txt: no node_modules, symlinks, non-builtin specifiers,
 * or build-machine paths (notices file checks checkoutRootIn only because
 * upstream licence prose may legitimately mention /home/ or /tmp/).
 */
export function assertLeanAgentTree(dir: string, options: { root?: string } = {}): string {
  const offenders: string[] = [];
  let files = 0;
  const label = path.basename(dir);
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const relative = `${label}/${prefix === "" ? entry.name : `${prefix}/${entry.name}`}`;
      if (entry.isSymbolicLink()) {
        offenders.push(`${relative}: a symlink`);
        continue;
      }
      if (entry.isDirectory()) {
        offenders.push(`${relative}: a directory (the tree holds the host scripts and ${NOTICES_FILE} only)`);
        continue;
      }
      if (!entry.isFile()) {
        offenders.push(`${relative}: not a regular file`);
        continue;
      }
      files += 1;
      const text = readFileSync(full, "utf8");
      const machine =
        entry.name === NOTICES_FILE ? checkoutRootIn(text, options.root) : machineShapeIn(text) ?? machineLiteralIn(text, options.root);
      if (machine !== undefined) {
        offenders.push(`${relative}: embeds the machine path ${JSON.stringify(machine)}; a package carries no path of the machine that built it`);
      }
      if (!entry.name.endsWith(".mjs")) {
        if (entry.name !== NOTICES_FILE) offenders.push(`${relative}: not a host script or ${NOTICES_FILE}`);
        continue;
      }
      for (const specifier of hostSpecifiers(text)) {
        offenders.push(`${relative}: names the specifier ${JSON.stringify(specifier)}; a staged host may name only node: built-ins`);
      }
    }
  };
  walk(dir, "");
  if (offenders.length > 0) {
    const more = offenders.length > 5 ? ` (${offenders.length - 5} more)` : "";
    throw new Error(`the ${label} tree is not lean: ${offenders.slice(0, 5).join("; ")}${more}`);
  }
  return `${label} is lean: ${files} files (host scripts and ${NOTICES_FILE} only), no node_modules, no symlinks, no package specifier, no machine path`;
}

const MACHINE_PATH_PATTERNS: readonly RegExp[] = [
  /\b[A-Za-z]:[\\/]/,
  /\/Users\//,
  /\/home\//,
  /\/tmp\//,
  /\/var\/folders\//,
  /AppData[\\/]/,
];

function machineShapeIn(text: string): string | undefined {
  for (const pattern of MACHINE_PATH_PATTERNS) {
    const match = pattern.exec(text);
    if (match !== null) return text.slice(match.index, match.index + 96).split(/\s/)[0];
  }
  return undefined;
}

function machineLiteralIn(text: string, root: string | undefined): string | undefined {
  const temp = tmpdir();
  if (temp !== "" && text.includes(temp)) return temp;
  return checkoutRootIn(text, root);
}

function checkoutRootIn(text: string, root: string | undefined): string | undefined {
  if (root === undefined || root === "") return undefined;
  for (const literal of [root, root.split(path.sep).join("/")]) {
    if (text.includes(literal)) return literal;
  }
  return undefined;
}
