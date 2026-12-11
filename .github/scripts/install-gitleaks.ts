import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const GITLEAKS_VERSION = "8.30.1";

export interface GitleaksReleaseAsset {
  asset: string;
  sha256: string;
  binaryName: string;
  archiveKind: "tar.gz" | "zip";
}

export const GITLEAKS_ASSETS: Readonly<Record<string, GitleaksReleaseAsset>> = {
  "Linux-X64": {
    asset: `gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`,
    sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
    binaryName: "gitleaks",
    archiveKind: "tar.gz",
  },
  "macOS-ARM64": {
    asset: `gitleaks_${GITLEAKS_VERSION}_darwin_arm64.tar.gz`,
    sha256: "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
    binaryName: "gitleaks",
    archiveKind: "tar.gz",
  },
  "Windows-X64": {
    asset: `gitleaks_${GITLEAKS_VERSION}_windows_x64.zip`,
    sha256: "d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e",
    binaryName: "gitleaks.exe",
    archiveKind: "zip",
  },
};

export function resolveAssetKey(
  runnerOs: string | undefined,
  runnerArch: string | undefined,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (runnerOs && runnerArch) return `${runnerOs}-${runnerArch}`;
  const osName = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : "Linux";
  const archName = arch === "arm64" ? "ARM64" : arch === "x64" ? "X64" : arch.toUpperCase();
  return `${osName}-${archName}`;
}

export function selectAsset(key: string): GitleaksReleaseAsset {
  const entry = GITLEAKS_ASSETS[key];
  if (!entry) {
    throw new Error(`unsupported runner ${key} for gitleaks ${GITLEAKS_VERSION} (supported: ${Object.keys(GITLEAKS_ASSETS).join(", ")})`);
  }
  return entry;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifySha256(bytes: Uint8Array, expectedHex: string, label: string): void {
  const actual = sha256Hex(bytes);
  if (actual.toLowerCase() !== expectedHex.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expectedHex}, got ${actual}`);
  }
}

export function downloadUrl(asset: string): string {
  return `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${asset}`;
}

export function extractArchive(archivePath: string, destDir: string, archiveKind: "tar.gz" | "zip"): void {
  if (archiveKind === "tar.gz") {
    const tarBin = Bun.which("tar") ?? "tar";
    const res = Bun.spawnSync({
      cmd: [tarBin, "-xzf", archivePath, "-C", destDir],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    if (res.exitCode !== 0) {
      throw new Error(`tar extraction failed (exit ${res.exitCode}): ${res.stderr.toString().trim() || res.stdout.toString().trim()}`);
    }
    return;
  }

  // On Windows, bsdtar (`C:\Windows\System32\tar.exe`) extracts `.zip` natively without requiring `unzip`.
  // Fall back to PowerShell Expand-Archive on Windows if tar is unavailable, or `unzip` on POSIX.
  if (process.platform === "win32") {
    const systemTar = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, "System32", "tar.exe")
      : null;
    const tarBin = (systemTar && existsSync(systemTar) ? systemTar : null) ?? Bun.which("tar");
    if (tarBin) {
      const res = Bun.spawnSync({
        cmd: [tarBin, "-xf", archivePath, "-C", destDir],
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      if (res.exitCode === 0) return;
      throw new Error(`tar zip extraction failed (exit ${res.exitCode}): ${res.stderr.toString().trim() || res.stdout.toString().trim()}`);
    }
    const ps = Bun.which("pwsh") ?? Bun.which("powershell") ?? "powershell.exe";
    const escapedArchive = archivePath.replace(/'/g, "''");
    const escapedDest = destDir.replace(/'/g, "''");
    const res = Bun.spawnSync({
      cmd: [
        ps,
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${escapedArchive}' -DestinationPath '${escapedDest}' -Force`,
      ],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    if (res.exitCode !== 0) {
      throw new Error(`Expand-Archive failed (exit ${res.exitCode}): ${res.stderr.toString().trim() || res.stdout.toString().trim()}`);
    }
    return;
  }

  const unzipBin = Bun.which("unzip") ?? "unzip";
  const res = Bun.spawnSync({
    cmd: [unzipBin, "-q", "-o", archivePath, "-d", destDir],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`unzip failed (exit ${res.exitCode}): ${res.stderr.toString().trim() || res.stdout.toString().trim()}`);
  }
}

export interface InstallOptions {
  runnerOs?: string;
  runnerArch?: string;
  installDir?: string;
  githubPathFile?: string;
  fetchBytes?: (url: string) => Promise<Uint8Array>;
  extract?: (archivePath: string, destDir: string, archiveKind: "tar.gz" | "zip") => void;
  probeVersion?: (binaryPath: string) => string;
}

function defaultProbeVersion(binaryPath: string): string {
  const res = Bun.spawnSync({
    cmd: [binaryPath, "version"],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  if (res.exitCode !== 0) {
    throw new Error(`gitleaks version check failed (exit ${res.exitCode}): ${res.stderr.toString().trim() || res.stdout.toString().trim()}`);
  }
  return res.stdout.toString().trim();
}

async function defaultFetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`failed to download ${url}: HTTP ${response.status} ${response.statusText}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function installGitleaks(options: InstallOptions = {}): Promise<{ binaryPath: string; version: string }> {
  const key = resolveAssetKey(options.runnerOs, options.runnerArch);
  const spec = selectAsset(key);
  const baseTemp = options.installDir ?? path.join(process.env.RUNNER_TEMP || tmpdir(), "gitleaks-bin");
  mkdirSync(baseTemp, { recursive: true });
  const binaryPath = path.join(baseTemp, spec.binaryName);
  const probe = options.probeVersion ?? defaultProbeVersion;

  // Check existence first so we never hit ENOENT probing a missing binary.
  if (existsSync(binaryPath)) {
    const installed = probe(binaryPath);
    if (installed.includes(GITLEAKS_VERSION)) {
      if (options.githubPathFile) appendFileSync(options.githubPathFile, `${baseTemp}\n`);
      return { binaryPath, version: installed };
    }
  }

  const archivePath = path.join(baseTemp, spec.asset);
  const fetchBytes = options.fetchBytes ?? defaultFetchBytes;
  const bytes = await fetchBytes(downloadUrl(spec.asset));
  verifySha256(bytes, spec.sha256, spec.asset);
  writeFileSync(archivePath, bytes);
  try {
    (options.extract ?? extractArchive)(archivePath, baseTemp, spec.archiveKind);
  } finally {
    rmSync(archivePath, { force: true });
  }

  if (!existsSync(binaryPath)) {
    throw new Error(`expected extracted binary at ${binaryPath}, but it was not found`);
  }
  if (process.platform !== "win32") {
    chmodSync(binaryPath, 0o755);
  }
  const version = probe(binaryPath);
  if (!version.includes(GITLEAKS_VERSION)) {
    throw new Error(`installed gitleaks reported version "${version}", expected ${GITLEAKS_VERSION}`);
  }
  if (options.githubPathFile) {
    appendFileSync(options.githubPathFile, `${baseTemp}\n`);
  }
  return { binaryPath, version };
}

export async function main(): Promise<number> {
  try {
    const result = await installGitleaks({
      runnerOs: process.env.RUNNER_OS,
      runnerArch: process.env.RUNNER_ARCH,
      githubPathFile: process.env.GITHUB_PATH,
    });
    process.stdout.write(`installed gitleaks ${result.version} at ${result.binaryPath}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`install-gitleaks: ${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
