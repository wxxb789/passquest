# Cross-platform rules

Pass Quest ships on **Windows, macOS and Linux**: the owner develops on all three, the 3-OS CI matrix
is the only proof of platform behaviour, and a green Linux job says nothing about Windows. Every path,
process and filesystem decision is made once, correctly, for all three — not patched after Windows CI
turns red.

## Paths (Go)

- `filepath.Join`, `filepath.IsAbs`, `filepath.ToSlash`, `filepath.VolumeName`. Never `"/" + name`,
  never `strings.Split(p, "/")`.
- User directories come from `os.UserConfigDir` / `os.UserHomeDir` / `os.TempDir`. `$HOME`, `~` and
  `%APPDATA%` are not portable source.
- A path literal such as `"/tmp/x.sqlite"` is **not absolute on Windows** (`filepath.IsAbs` is false),
  so validation rejects it and the test then blames the product. Build fixtures with `t.TempDir()` and
  `filepath.Join`. The `portable-paths` gate enforces this: a literal that is genuinely pure string data
  must carry `// portable-paths: allow <why>` on its own line (the marker covers one line, nothing more).
- The `portable-paths` gate asks `go/parser` for real string literals, so a backticked raw string
  (`C:\Users\…`) and an escaped one are both caught, while prose in a comment is not.
- Compare normalised forms: `filepath.ToSlash(filepath.Clean(p))`, and mask the temp prefix before
  comparing against a golden. Never substitute a path into serialised JSON by text replacement — the
  JSON encoder escapes separators (`C:\\Users\\…`), so the substitution silently misses. Decode, then
  substitute, then compare.
- SQLite file URIs are built, not concatenated (`internal/store.sqliteURI`): POSIX and macOS give
  `file:///home/u/db.sqlite`, Windows gives `file:///C:/Users/u/db.sqlite`, a UNC path gives
  `file:////server/share/db.sqlite`. The `_pragma`/`_txlock` query must survive byte-identically.
  A raw `url.URL{Path: "C:\\Users\\…"}` produces `file:C:%5CUsers…` — which is what broke Windows CI
  once already.

## Processes (Go)

- `exec.Command` with an argument slice. No shell string building, no assumption about quoting rules;
  PowerShell and `sh` disagree about `$`, backslash and quotes.
- Signals are POSIX API. `os.FindProcess` succeeds for any pid on Windows and `Process.Signal` refuses
  everything but `Kill`, so cancellation must travel through the durable control file the host polls
  (`internal/agent`); a signal is an optimisation on POSIX only.
- There are no POSIX process groups on Windows: no group kill, no negative pid. The desktop app reaps
  hosts with a kill-on-close job object (`internal/desktop/children_windows.go`); the CLI's bounded
  `killProcess` fallback covers the rest.

## Filesystem semantics

- POSIX mode bits are not a correctness property. `os.Chmod(0o600)` does not create a restrictive ACL
  on Windows; assert a mode only behind `runtime.GOOS != "windows"` and report the assertion as skipped
  rather than weakening it silently.
- Paths are case-insensitive on Windows and macOS by default, and may be longer than 260 characters
  without the long-path opt-in. Do not rely on case sensitivity, and do not assume `A` and `a` differ.
- Do not assume a file can be deleted while open, or renamed over an open handle.

## The Node host

- `node:path` `join`/`resolve`, `os.tmpdir()`, `os.homedir()`. No `/` concatenation.
- `new URL(...).hostname` returns bracketed IPv6 (`[::1]`); Go's `ValidateEndpoint` sees the unbracketed
  form. Normalise before comparing, or the same endpoint is accepted by one layer and refused by the
  other.
- A child process on Windows is killed with `taskkill`-level semantics, not with a signal.
- The Anki host validates its endpoint in Go and again in `agent/anki-host.mjs`; `new URL(...).hostname`
  returns a bracketed IPv6 address, so the host strips brackets before the loopback check. An
  IPv4-mapped loopback is accepted on both sides: Go's `netip.IsLoopback` accepts it, and the host
  decodes the URL form `::ffff:7f00:1` back to an IPv4 loopback. Only a loopback endpoint is accepted
  on either side.
- The search host validates its endpoint in Go and again in Node: `https` off-loopback, plain `http`
  only for a loopback stub, no userinfo/query/fragment, and a path is allowed. It posts one bounded
  body and never opens a candidate URL.
- A note export is written to a temporary file in the destination directory and renamed over the
  target. The file is `0600` on POSIX; a parent directory the export creates is `0700`, while an
  existing directory keeps its mode. Windows has no POSIX mode, so only the content and replacement
  are asserted there.

## Shell output

- A command the learner copies is shell text, and the shell is detected rather than assumed. `next`
  classifies the environment into one of three families — `sh` (`sh`, `bash`, `zsh`, `dash`, `ksh`,
  `mksh`, `ash`), `cmd.exe`, PowerShell — in this order: `PASSQUEST_SHELL=sh|cmd|powershell`
  (explicit; an unknown value is an exit-2 `invalid_input` error, never a silent fallback), `SHELL`
  naming a POSIX shell, `PSModulePath`, `ComSpec` on Windows, then POSIX as a recorded default.
- No environment variable is authoritative: cmd.exe keeps an inherited `SHELL`, Windows defines
  `PSModulePath` machine-wide, and a PowerShell process inherits the login shell's `SHELL`. The guess
  is therefore printed beside the command with its source and the override hint, and `next --json`
  records it in `shell.{family,detected_from,detail,override}`. A wrong guess is visible before the
  paste, not after it.
- Quoting per family (`internal/cmdline/shell.go`, shared by both adapters):
  - `sh`: single quotes, with `'\''` for an embedded quote. Nothing inside expands, so `$`,
    backticks, `"`, `%`, `!`, spaces and non-ASCII text arrive unchanged. Proven by a round trip
    through a real `sh -c` wherever `sh` is on `PATH`; where it is absent the table test still pins
    the text. No test is marked `skip`, which the gate forbids.
  - PowerShell: single quotes, with `''` for an embedded quote. Same literal guarantee.
  - `cmd.exe`: double quotes, with `""` for an embedded quote and a doubled backslash before the
    closing quote (C-runtime argument parsing). cmd.exe has **no** escape for `%` outside a batch
    file, so a value containing a `%NAME%` variable reference still expands after a paste; `next`
    prints a warning when the command it rendered contains `%` and the family is `cmd`. Delayed
    expansion (`!`) is off by default and is not defended against.
- The Windows forms are pinned by table tests over spaces, `$`, backticks, `"`, `'`, `%`, `!` and
  non-ASCII text. The 3-OS CI run is what proves the
  shells, as for every other platform claim here.

## Packaging

One sequence (`bun run package`, `.harness/lib/package-build.ts`) builds every package: the frontend
bundle, the staged resources (`agent/*.mjs` — one self-contained bundle per host that imports a
package, a byte-identical copy for every other host — a pinned Node runtime, the icon), then
`go tool mygo build` from `mygo.json`.

- **Windows** gets the per-user NSIS installer into `%LOCALAPPDATA%\Programs\Pass Quest`, no admin:
  a silent install is `/S` with an unquoted `/D=<dir>` (NSIS ignores a quoted `/D=`), so a test
  prefix under a temp tree holding a space moves to a short directory under the drive root. The
  installer writes the HKCU uninstall key and the shortcuts it creates into the real shell folders, which
  neither `/D=` nor an environment redirection moves.
- **macOS** gets the `.app` inside a `.dmg`, built only on macOS (ad-hoc signed; no notarization, so
  Gatekeeper blocks a downloaded copy). The bundle's `Info.plist` declares macOS 26 as the floor
  (`mygo.json`'s `macos.minimumSystemVersion`, the binding floor above the linker's `minos 13.0`),
  and the supported pair is macOS 26 and 27 on Apple silicon. The public tap
  `wxxb789/homebrew-tap` carries a cask that installs the release's `.dmg` with the quarantine flag
  cleared, so `brew install --cask wxxb789/tap/pass-quest` never meets Gatekeeper (the browser path
  still does; `docs/install.md`). MyGo's resources directory is the bundle's `Contents/Resources`,
  which is where the packaged app resolves `agent/` and the Node runtime.
- **Linux** gets MyGo's binary plus a `.harness/lib/appimage.ts` AppImage, built with a pinned
  `appimagetool` 1.9.1 and a pinned type2 runtime 20251108 (both SHA-256 checked; linux-x64 only). The
  AppDir is assembled in the OS temp directory so its modes are real: 0755 for directories and
  executables, 0644 otherwise. Where FUSE is absent the image runs from its own extraction
  (`APPIMAGE_EXTRACT_AND_RUN=1`, equivalent to `--appimage-extract-and-run`), which is how CI
  launches it.
- The Node runtime is pinned per platform and archive (`win32-x64`, `darwin-arm64`, `darwin-x64`,
  `linux-x64`), each archive's SHA-256 from `SHASUMS256.txt`; a target with no pin fails instead of
  falling back to another platform's runtime. Staging ships no third-party package and no trace of
  the machine that built it: a staged host that names a specifier which is not a `node:` built-in,
  an agent tree holding a file that is neither a host script nor the notices file, and a staged
  host embedding a path of the build machine (a drive path, a user home, a temp directory) each
  fails the run (`assertLeanAgentTree`) instead of shipping a tree that cannot run where it lands
  or that names the account it was built in. `agent/THIRD-PARTY-NOTICES.txt` is the one file that
  is not read for those shapes: it carries the inlined packages' own licence prose, which may name
  `/home/` or `/tmp/` legitimately, and `tmpdir()` is machine-spelled itself ("/tmp" on Linux), so
  the shape rule would refuse one licence text on one OS and accept it on another. It is refused
  for one literal instead — the checkout root, in both spellings — which no licence text can name
  and the assembly never writes, so a leak from the assembly or a header naming a path still fails;
  its bytes come from the packages' own licence files, the SPDX MIT fallback and headers the
  assembly builds from package names, versions and package-relative file names.
- A package carries no second app executable (only the bundled Node runtime beside it): on Windows the GUI-subsystem binary is the CLI too when
  given arguments, and its stdout over an inherited pipe is how the durable host runs
  `agent record-step` (`-H=windowsgui` hides the window, not the pipe).
- The packaged app's per-user data directory is refused when it lands inside the app's own files (its
  executable or resources directory, `internal/desktop/paths.go`); a binary placed in the user's home
  or one of its ancestors is a loose file, not an install, and is not refused.
- CI builds and smoke-installs one package per runner (`package-smoke`, group `package`), so the
  runner's architecture is the package's: `windows-latest` and `ubuntu-latest` are x64, and
  `macos-latest` is arm64.

## Tests

- Fixtures: `t.TempDir()` + `filepath.Join`. Scope a platform difference with an explicit `GOOS` field
  in a table test (see `internal/store/store_test.go` `sqliteURI` cases) instead of hoping the assertion
  holds everywhere.
- Goldens: no absolute paths stored; decode → substitute temp prefix → normalise separators → compare.
- Prove a Windows-only behaviour with a fixture that reproduces the shape on any OS (an escaped
  `C:\\…` string, a bracketed IPv6 URL) plus the 3-OS run. A test that can only fail on Windows is a
  test nobody can debug locally.

## Gates

`bun run gate` → 27 gates; `portable-paths` fails on a platform-bound literal, `go test` and the smoke
gates run on all three OS in CI. CI runs it as four groups (`core`, `desktop`, `package`, `self-test`)
per OS; `bun run gate` with no argument still runs all 27.
