/**
 * Stages the resources a package carries (goal 0013 P2; goal 0016 P1): the
 * agent hosts, the pinned Node 26.14.0 LTS runtime and the app icon. A host that
 * imports a package is staged as one self-contained ESM bundle built from a
 * generated entry; a host that imports nothing but `node:` built-ins is
 * copied byte-identically. No package carries node_modules: what the app does
 * not load is not shipped. `mygo.json` lists the tree, so
 * `go tool mygo build` copies it into the app (mygo.PathResources), where
 * internal/hostpaths resolves the hosts and the runtime from.
 *
 * The generated input to a bundle — the entry — and bun's metafile are
 * intermediates in build/package-cache/bundles beside the staged tree: they
 * never ship, and the tree's check fails if anything of the machine that
 * built it — a path, a temp directory, an account name — reached the files
 * that do.
 *
 * Nothing about that tree is taken on trust: every package a bundle inlined
 * is read back out of the metafile and must be one `bun.lock` pins
 * (bundlePackages, lockProblems), and the licence texts of the packages each
 * bundle inlined are assembled into agent/THIRD-PARTY-NOTICES.txt beside the
 * hosts (goal 0016 P4, notices.ts).
 *
 * The tree lives under build/, which is gitignored: nothing here is committed,
 * and the gates keep building the development app through buildDesktop.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Hex } from "./hash.ts";
import { stringField } from "./json.ts";
import type { StagedNotices } from "./notices.ts";
import {
  AGENT_DIR,
  cacheDir,
  DURABLE_HOST,
  NOTICES_FILE,
  stageAgent,
} from "./package-agent.ts";
import { iconPng } from "./package-icon.ts";
import { executable, run } from "./process.ts";

export {
  AGENT_DIR,
  assertLeanAgentTree,
  bundleEntrySource,
  bundleHost,
  bundlePackages,
  cacheDir,
  DURABLE_HOST,
  emptyInlinedSetProblem,
  LOCK_FILE,
  lockedVersions,
  lockProblems,
  NOTICES_FILE,
  noticeSource,
  runtimeResolutionUses,
  stageAgent,
} from "./package-agent.ts";
export type { HostBundle, NoticeFs, StagedAgentTree, StagedHost } from "./package-agent.ts";
export { iconPng } from "./package-icon.ts";

/** The staged tree, under the gitignored build/ directory. */
export const STAGE_DIR = "build/package";

/** The Node runtime every package carries. */
export const NODE_VERSION = "26.14.0";

const PLATFORMS = ["win32", "darwin", "linux"] as const;
const ARCHS = ["x64", "arm64"] as const;

/** The systems a package is built for, spelled as Node pins them. */
export type PackagePlatform = (typeof PLATFORMS)[number];
/** The architectures a package is built for, spelled as Node pins them. */
export type PackageArch = (typeof ARCHS)[number];

/** One package target: the system and architecture a build produces its package for. */
export interface PackageTarget {
  platform: PackagePlatform;
  arch: PackageArch;
}

/** The target a `--target` argument names: `<platform>-<arch>`, as in linux-x64. */
export function parseTarget(value: string): PackageTarget {
  const [platform, arch, ...rest] = value.split("-");
  const platforms: readonly string[] = PLATFORMS;
  const arches: readonly string[] = ARCHS;
  if (rest.length > 0 || !platforms.includes(platform) || !arches.includes(arch)) {
    throw new Error(
      `--target ${value}: want <platform>-<arch>, where platform is ${PLATFORMS.join(", ")} and arch is ${ARCHS.join(", ")}`,
    );
  }
  return { platform: platform as PackagePlatform, arch: arch as PackageArch };
}

/**
 * The target of the machine running the build. Only this target's staged
 * runtime can be executed here; a package for another target is staged,
 * built and then run where it ships.
 */
export function hostTarget(): PackageTarget {
  return { platform: process.platform as PackagePlatform, arch: process.arch as PackageArch };
}

/** Go's spelling of a target, as MyGo's `-platform` and Go's GOOS/GOARCH take it. */
export function goTarget(target: PackageTarget): string {
  return `${target.platform === "win32" ? "windows" : target.platform}/${target.arch === "x64" ? "amd64" : target.arch}`;
}

/** The directory MyGo writes a target's output to (mygo.json `out`), relative to the root. */
export function targetDir(target: PackageTarget): string {
  return `build/${goTarget(target).replace("/", "-")}`;
}

/**
 * One platform's Node runtime: the official archive, its executable inside it,
 * where the app looks for that executable, and the archive's SHA-256 as
 * nodejs.org/dist/v<NODE_VERSION>/SHASUMS256.txt publishes it (cross-checked
 * against the downloaded bytes when the pins were written).
 */
export interface NodePin {
  /** process.platform of the target. */
  platform: PackagePlatform;
  /** process.arch of the target. */
  arch: PackageArch;
  /** The archive's file name under nodejs.org/dist/v<NODE_VERSION>/. */
  archive: string;
  /** SHA-256 of that archive. */
  sha256: string;
  /** The executable inside the archive. */
  member: string;
  /** Where it is staged, relative to the resources root. */
  path: string;
}

export const NODE_PINS: readonly NodePin[] = [
  {
    platform: "win32",
    arch: "x64",
    archive: "node-v26.14.0-win-x64.zip",
    sha256: "3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c",
    member: "node-v26.14.0-win-x64/node.exe",
    path: "node/node.exe",
  },
  {
    platform: "darwin",
    arch: "arm64",
    archive: "node-v26.14.0-darwin-arm64.tar.gz",
    sha256: "1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe",
    member: "node-v26.14.0-darwin-arm64/bin/node",
    path: "node/bin/node",
  },
  {
    platform: "darwin",
    arch: "x64",
    archive: "node-v26.14.0-darwin-x64.tar.gz",
    sha256: "beb83702da2b17cef03a9b714ece776ccdc4cc424c21d6403e4f5d12d9a74ce8",
    member: "node-v26.14.0-darwin-x64/bin/node",
    path: "node/bin/node",
  },
  {
    platform: "linux",
    arch: "x64",
    archive: "node-v26.14.0-linux-x64.tar.xz",
    sha256: "9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1",
    member: "node-v26.14.0-linux-x64/bin/node",
    path: "node/bin/node",
  },
];

/** The pin for a platform, or a failure naming the targets that are pinned. */
export function nodePin(platform: string = process.platform, arch: string = process.arch): NodePin {
  const pin = NODE_PINS.find((candidate) => candidate.platform === platform && candidate.arch === arch);
  if (pin) return pin;
  const known = NODE_PINS.map((candidate) => `${candidate.platform}/${candidate.arch}`).join(", ");
  throw new Error(`no Node ${NODE_VERSION} runtime is pinned for ${platform}/${arch}; pinned: ${known}`);
}

/**
 * Every source outside this file that carries the pinned runtime's version,
 * with the token it prints the version as. The package gate compares them all
 * with NODE_VERSION before its first case: no gate parses these lines, so a
 * `mise.toml`, workflow or guide sentence left behind by a half-done bump
 * would otherwise ship beside the new runtime.
 */
export const NODE_PIN_SOURCES: Readonly<Record<string, RegExp>> = {
  "mise.toml": /^node\s*=\s*"([^"]+)"/m,
  ".github/workflows/gate.yml": /^\s*node-version:\s*"([^"]+)"/m,
  "docs/install.md": /pinned Node ([0-9][0-9.]*) runtime/,
  "docs/install.zh-CN.md": /Node ([0-9][0-9.]*) 运行时/,
  ".harness/lib/package.ts": /the pinned Node ([0-9][0-9.]*) LTS runtime/,
};

/** Reads every pin source under a root; a file that cannot be read stays undefined, which nodePinProblems reports. */
export function readNodePinSources(root: string): Record<string, string | undefined> {
  const texts: Record<string, string | undefined> = {};
  for (const label of Object.keys(NODE_PIN_SOURCES)) {
    try {
      texts[label] = readFileSync(path.join(root, ...label.split("/")), "utf8");
    } catch {
      texts[label] = undefined;
    }
  }
  return texts;
}

/** One named failure per source that disagrees with NODE_VERSION, or carries no version token at all. */
export function nodePinProblems(texts: Readonly<Record<string, string | undefined>>): string[] {
  const problems: string[] = [];
  for (const [label, pattern] of Object.entries(NODE_PIN_SOURCES)) {
    const found = pattern.exec(texts[label] ?? "")?.[1];
    if (found === undefined) problems.push(`${label}: no pinned Node version found`);
    else if (found !== NODE_VERSION) problems.push(`${label}: pinned Node reads ${found}, want ${NODE_VERSION}`);
  }
  return problems;
}

/** One entry of the staged tree: a file, or a directory as one line. */
export interface StageEntry {
  /** Path under the stage directory, with slashes. */
  path: string;
  files: number;
  bytes: number;
}

export interface StagedResources {
  /** The absolute stage directory. */
  dir: string;
  /** The staged runtime's absolute path. */
  node: string;
  /** The notices the staged bundles required: what agent/THIRD-PARTY-NOTICES.txt carries (goal 0016 P4). */
  notices: StagedNotices;
  /** The tree, one entry per file and per folded directory, in path order. */
  entries: StageEntry[];
  files: number;
  bytes: number;
  /** What the checks printed (the lean-tree scan, and where the runtime can run, the staged host's status probe). */
  checks: string[];
}

export interface StageOptions {
  /** Progress lines, one per step; a build log, not gate output. */
  log?: (line: string) => void;
  /** The target to stage for; the host by default. */
  target?: PackageTarget;
}

/**
 * Writes the whole resources tree into build/package. Every host that names a
 * package is bundled into one self-contained ESM file (bundleHost) and every
 * other host is copied byte-identically; the pinned Node runtime comes from
 * the cached archive of the target's platform, and the icon is drawn here. The
 * tree is proved lean (assertLeanAgentTree), and where the target is this
 * machine's, the staged runtime loads the host that carries the packages and
 * answers a `status` request, which is what proves the tree before a build
 * copies it. A package for another target is proved where it runs.
 */
export async function stageResources(root: string, options: StageOptions = {}): Promise<StagedResources> {
  const log = options.log ?? (() => {});
  const target = options.target ?? hostTarget();
  const dir = path.join(root, STAGE_DIR);
  const pin = nodePin(target.platform, target.arch);
  clearStage(dir);
  mkdirSync(dir, { recursive: true });
  log(`target: ${target.platform}-${target.arch}`);

  const staged = await stageAgent(root, dir);
  const hosts = staged.hosts;
  if (hosts.length === 0) throw new Error("agent/ holds no host scripts to package");
  const bundled = hosts.filter((host) => host.bundled);
  log(`agent: ${hosts.length} host scripts (${bundled.length} bundled, ${hosts.length - bundled.length} copied byte-identical)`);
  for (const host of bundled) log(`agent/${host.host}: ${host.specifiers.length} specifiers pinned, ${host.bytes} bytes`);
  const noticesFile = path.join(dir, AGENT_DIR, NOTICES_FILE);
  log(
    `agent/${NOTICES_FILE}: ${staged.notices.packages.length} inlined package(s), ${staged.notices.texts.length} text(s), ${statSync(noticesFile).size} bytes`,
  );
  const node = await stageNodeRuntime(dir, cacheDir(root), pin, log);
  log(`node ${NODE_VERSION}: ${STAGE_DIR}/${pin.path}`);
  const icon = path.join(dir, "icon.png");
  writeFileSync(icon, iconPng());
  log(`icon: ${STAGE_DIR}/icon.png (${statSync(icon).size} bytes)`);

  const checks = [staged.check, ...(await checkStagedFor(dir, pin, target))];
  for (const line of checks) log(`check: ${line}`);
  const { entries, files, bytes } = summarize(dir);
  return { dir, node, notices: staged.notices, entries, files, bytes, checks };
}

/**
 * Empties the staged tree (the download cache lives outside it): an entry an older
 * staging layout left would otherwise stay in the listing below while
 * `mygo.json` packs only agent/ and node/, and a temporary directory a failed
 * run left would stay until someone noticed it.
 */
function clearStage(dir: string): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

/** How long one archive's whole download may take before it fails. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * One pinned build artifact, downloaded into the cache once and checked
 * against its SHA-256 every time. `label` names the artifact in the progress
 * line and `published` names where the pin was published, for a mismatch.
 */
export async function fetchPinned(options: {
  cache: string;
  asset: string;
  url: string;
  sha256: string;
  label: string;
  published: string;
  log: (line: string) => void;
}): Promise<string> {
  const { cache, asset, url, sha256, label, published, log } = options;
  mkdirSync(cache, { recursive: true });
  const file = path.join(cache, asset);
  if (!existsSync(file)) {
    log(`${label}: downloading ${url}`);
    const part = `${file}.part`;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      await Bun.write(part, response);
    } catch (error) {
      rmSync(part, { force: true });
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${url}: download failed within ${DOWNLOAD_TIMEOUT_MS / 60000} minutes: ${reason}`);
    }
    renameSync(part, file);
  }
  const sum = sha256Hex(new Uint8Array(await Bun.file(file).arrayBuffer()));
  if (sum !== sha256) {
    throw new Error(`${asset}: SHA-256 ${sum}, want ${sha256} (${published})`);
  }
  return file;
}

/** Downloads, verifies and extracts the pinned runtime for the target's platform. */
async function stageNodeRuntime(dir: string, cache: string, pin: NodePin, log: (line: string) => void): Promise<string> {
  const archive = await fetchPinned({
    cache,
    asset: pin.archive,
    url: `https://nodejs.org/dist/v${NODE_VERSION}/${pin.archive}`,
    sha256: pin.sha256,
    label: `node ${NODE_VERSION}`,
    published: `nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`,
    log,
  });
  const dest = path.join(dir, pin.path);
  mkdirSync(path.dirname(dest), { recursive: true });
  const unpack = mkdtempSync(path.join(dir, "unpack-"));
  try {
    const binary = await extractMember(archive, pin.member, unpack);
    assertPlatformExecutable(binary, pin.platform, `${pin.archive}: ${pin.member}`);
    renameSync(binary, dest);
  } finally {
    rmSync(unpack, { recursive: true, force: true });
  }
  // Cross-staged on Windows the bit is meaningless here; the AppImage and the
  // packages set it where the runtime ships (buildAppImage chmods node).
  if (process.platform !== "win32") chmodSync(dest, 0o755);
  return dest;
}

/** Fails unless file starts with the native executable header of platform. */
export function assertPlatformExecutable(file: string, platform: NodePin["platform"], label: string): void {
  const header = Buffer.alloc(4);
  const fd = openSync(file, "r");
  try {
    readSync(fd, header, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  const magic = header.toString("hex");
  if (!EXECUTABLE_MAGIC[platform].some((prefix) => magic.startsWith(prefix))) {
    throw new Error(`${label} starts with ${magic}, not a ${platform} executable`);
  }
}

/** The first bytes of a native executable per platform: PE, Mach-O, ELF. */
const EXECUTABLE_MAGIC: Record<NodePin["platform"], string[]> = {
  win32: ["4d5a"],
  darwin: ["cffaedfe", "cafebabe"],
  linux: ["7f454c46"],
};

/**
 * One archive member, extracted into dir: the file's path. Each platform's own
 * tar reads its own archive format (bsdtar reads the Windows zip, GNU tar and
 * bsdtar read the macOS and Linux tarballs); only the needed member is
 * extracted, never the whole distribution. The member is a native executable
 * of about 90 MB, so it goes to disk rather than through run()'s text stdout,
 * which would mangle it.
 */
async function extractMember(archive: string, member: string, dir: string): Promise<string> {
  const tar = tarExecutable();
  const result = await run(tar, ["-x", "-C", dir, "-f", archive, member]);
  if (result.code !== 0) {
    throw new Error(`${tar} -x ${path.basename(archive)} ${member} exited ${result.code}: ${result.stdout}${result.stderr}`);
  }
  const binary = path.join(dir, ...member.split("/"));
  if (!existsSync(binary)) throw new Error(`${path.basename(archive)} holds no member ${member}`);
  return binary;
}

/** The tar that reads the host's archive: Windows' own bsdtar is a full path, not PATH's. */
function tarExecutable(): string {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    return executable(path.join(systemRoot, "System32", "tar"));
  }
  return executable("tar");
}

/**
 * The runtime checks, run only where the staged runtime is executable: a
 * package for another target is proved by its tests there (its archive's
 * SHA-256 and executable magic were checked when it was unpacked), and the
 * lean-tree check covers the tree either way.
 */
async function checkStagedFor(dir: string, pin: NodePin, target: PackageTarget): Promise<string[]> {
  if (target.platform === process.platform && target.arch === process.arch) return checkStaged(dir, pin);
  return [
    `the ${target.platform}-${target.arch} runtime was not run: it does not execute on ${process.platform}-${process.arch}; the package proves it where it ships`,
  ];
}

/**
 * Proves the staged tree with the staged runtime: the runtime runs at all, and
 * the staged durable host — the one host that carries packages, so the one
 * bundle — loads on it and answers a `status` request, from a temp directory
 * with no node_modules anywhere near it. This is a load proof: a bundle that
 * lost a module's initialization answers `status` and still faults on a real
 * brief, which the durable matrix and the package smoke's brief case prove
 * where behaviour matters.
 */
async function checkStaged(dir: string, pin: NodePin): Promise<string[]> {
  const node = path.join(dir, pin.path);
  const version = await run(node, ["--version"]);
  if (version.code !== 0) throw new Error(`${node} --version exited ${version.code}: ${version.stdout}${version.stderr}`);
  if (version.stdout.trim() !== `v${NODE_VERSION}`) {
    throw new Error(`${node} --version printed ${version.stdout.trim()}, want v${NODE_VERSION}`);
  }
  const host = path.join(dir, AGENT_DIR, DURABLE_HOST);
  const probe = mkdtempSync(path.join(tmpdir(), "passquest-stage-probe-"));
  try {
    const store = path.join(probe, "store.sqlite");
    writeFileSync(store, "");
    const request = JSON.stringify({
      protocol_version: 1,
      run_id: "run-19700101T000000Z-00000000",
      store_path: store,
      mode: "status",
    });
    const started = performance.now();
    const answer = await run(node, [host], { cwd: probe, stdin: request });
    let document: unknown;
    try {
      document = JSON.parse(answer.stdout);
    } catch {
      document = undefined;
    }
    const state = stringField(document, "state") ?? "";
    if (answer.code !== 0 || state !== "status") {
      throw new Error(
        `${DURABLE_HOST} did not answer status on the staged runtime (exit ${answer.code}, state ${JSON.stringify(state)}):\n${answer.stdout}${answer.stderr}`,
      );
    }
    return [
      `node --version: ${version.stdout.trim()}`,
      `${DURABLE_HOST} answered status on the staged runtime in ${Math.round(performance.now() - started)} ms`,
    ];
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

/** Counts a file, or a tree's regular files and bytes. */
function count(target: string): { files: number; bytes: number } {
  if (statSync(target).isFile()) return { files: 1, bytes: statSync(target).size };
  let files = 0;
  let bytes = 0;
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) walk(child);
      else {
        files += 1;
        bytes += statSync(child).size;
      }
    }
  };
  walk(target);
  return { files, bytes };
}

/**
 * The tree as printed lines: every file at the top level and inside a
 * top-level directory; a deeper directory is folded into one line with its
 * file count and bytes.
 */
function summarize(dir: string): { entries: StageEntry[]; files: number; bytes: number } {
  const entries: StageEntry[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = path.join(dir, entry.name);
    if (entry.isFile()) entries.push({ path: entry.name, ...count(child) });
    else {
      for (const nested of readdirSync(child, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const target = path.join(child, nested.name);
        entries.push({ path: `${entry.name}/${nested.name}`, ...count(target) });
      }
    }
  }
  const files = entries.reduce((total, entry) => total + entry.files, 0);
  const bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  return { entries, files, bytes };
}
