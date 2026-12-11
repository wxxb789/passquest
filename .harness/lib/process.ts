import { closeSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  /**
   * Hand the child exactly `env` instead of this process's environment with
   * `env` layered on top; the caller then carries everything the child needs
   * (PATH, SystemRoot, TEMP, HOME). The desktop launches already work this way
   * (.harness/lib/desktop.ts): a launch must not inherit a PASSQUEST_*
   * variable the developer's shell happens to carry, which is what cleanEnv
   * exists for.
   */
  replaceEnv?: boolean;
  stdin?: string;
  /** Hard deadline in milliseconds; when exceeded, the process tree is killed and `timedOut` is set. */
  timeoutMs?: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/**
 * Resolves an executable name via `Bun.which` (full PATHEXT lookup on Windows,
 * finding `.exe`, `.cmd`, `.bat` shims instead of naively appending `.exe`).
 * Falls back to `name` (or `${name}.exe` on Windows when no extension is present
 * and `name` is a path to a binary being built) when not on PATH.
 */
export function executable(name: string): string {
  if (name.includes("/") || name.includes("\\") || path.isAbsolute(name)) {
    if (process.platform === "win32" && !/\.(exe|cmd|bat|com)$/i.test(name)) {
      return `${name}.exe`;
    }
    return name;
  }
  const found = Bun.which(name);
  if (found) return found;
  if (process.platform !== "win32") return name;
  if (/\.(exe|cmd|bat|com)$/i.test(name)) return name;
  return `${name}.exe`;
}

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

/**
 * Returns the filesystem's canonical path (resolving 8.3 short paths on
 * Windows such as `RUNNER~1` per harness-standard §10.5) when the path exists,
 * or `path.resolve(target)` otherwise.
 */
export function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Kills a process and its descendants cleanly across platforms without throwing.
 * On Windows uses `taskkill /PID <pid> /T /F` (with `windowsHide: true`).
 */
export async function killProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    try {
      const killer = Bun.spawn({
        cmd: [Bun.which("taskkill") ?? "taskkill.exe", "/PID", String(pid), "/T", "/F"],
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
      await killer.exited;
    } catch {
      // Best effort: process may already have exited.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/**
 * Resolve an executable for spawning, honoring `options.env.PATH` when provided.
 */
function resolveForSpawn(cmd: string, env: Record<string, string | undefined>): string {
  if (cmd.includes("/") || cmd.includes("\\") || path.isAbsolute(cmd)) return cmd;
  const pathEnv = env.PATH ?? env.Path;
  const found = Bun.which(cmd, pathEnv !== undefined ? { PATH: pathEnv } : undefined);
  return found ?? cmd;
}

/**
 * Spawn one process without a shell. Captures stdout/stderr via temp files so a
 * timed-out child whose grandchild inherits stdio pipes cannot hang waiting for
 * pipe EOF on Windows (§10.3). A missing executable is a result, not a throw.
 */
export async function run(cmd: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const env: Record<string, string | undefined> = options.env
    ? options.replaceEnv === true
      ? options.env
      : { ...process.env, ...options.env }
    : process.env;
  const resolved = resolveForSpawn(cmd, env);
  const captureDir = mkdtempSync(path.join(tmpdir(), "passquest-run-"));
  const stdoutPath = path.join(captureDir, "stdout.log");
  const stderrPath = path.join(captureDir, "stderr.log");
  let stdoutFd: number | null = null;
  let stderrFd: number | null = null;
  let proc: Bun.Subprocess;
  try {
    stdoutFd = openSync(stdoutPath, "w");
    stderrFd = openSync(stderrPath, "w");
    proc = Bun.spawn({
      cmd: [resolved, ...args],
      cwd: options.cwd,
      stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
      stdout: stdoutFd,
      stderr: stderrFd,
      env,
      windowsHide: true,
    });
    // Parent closes its copies once inherited by the child so Windows can read/delete the files cleanly.
    closeSync(stdoutFd);
    stdoutFd = null;
    closeSync(stderrFd);
    stderrFd = null;
  } catch (error) {
    if (stdoutFd !== null) try { closeSync(stdoutFd); } catch { /* ignore */ }
    if (stderrFd !== null) try { closeSync(stderrFd); } catch { /* ignore */ }
    rmSync(captureDir, { recursive: true, force: true });
    return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
  let timedOut = false;
  let timer: Timer | undefined;
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(proc.pid);
    }, options.timeoutMs);
  }
  let code: number;
  try {
    code = await proc.exited;
  } finally {
    clearTimeout(timer);
  }
  try {
    const [stdout, stderr] = await Promise.all([
      Bun.file(stdoutPath).slice(0, MAX_CAPTURE_BYTES).text(),
      Bun.file(stderrPath).slice(0, MAX_CAPTURE_BYTES).text(),
    ]);
    return timedOut ? { code: code === 0 ? 124 : code, stdout, stderr, timedOut: true } : { code, stdout, stderr };
  } finally {
    try {
      rmSync(captureDir, { recursive: true, force: true });
    } catch { /* ignore late-closing child handles */ }
  }
}

/**
 * `run` with the command, its exact argv and its exit code on stdout — the
 * evidence lines the cask tools' logs quote. An argument a shell would read is
 * JSON-quoted in the line, so the log holds the argv as it was passed.
 */
export async function loggedRun(cmd: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const shown = [cmd, ...args].map((arg) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg)));
  console.log(`[run] ${shown.join(" ")}`);
  const result = await run(cmd, [...args], options);
  console.log(`[run] exit ${result.code}`);
  return result;
}

export function outputLines(result: RunResult): string[] {
  return resultText(result).split("\n").filter((line) => line.trim() !== "");
}

/** One command's output with its two streams joined and line endings normalized, for logs and failure lines. */
export function resultText(result: RunResult): string {
  return `${result.stdout}${result.stderr}`.replace(/\r\n/g, "\n");
}

/** The last `lines` lines of a text, trimmed: the desktop gates and the cask tools bound a failure line with this. */
export function tail(text: string, lines = 12): string {
  return text.replace(/\r\n/g, "\n").trim().split("\n").slice(-lines).join("\n");
}

/**
 * The wrapper the cask tools end with: `main` decides the exit code, and a
 * throw out of it is one `name: message` line and exit 1.
 */
export async function runMain(name: string, main: (argv: readonly string[]) => Promise<number>): Promise<void> {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
