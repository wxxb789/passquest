# Harness

The harness is the part of this repository that makes a claim checkable by a machine. It is expected
to grow with the product: a new capability that nothing can verify is unfinished work.

Binding project conventions (stack, truth ownership, layout, uncertainty protocol):
[`conventions.md`](conventions.md).

## One entry point

```bash
bun run gate
```

The root `gate` script is one pointer, never an `&&` chain: CI and a local run both execute
`.harness/gate.ts`. There is no second gate definition. Layout, groups, statuses and platform
limits: [`.harness/README.md`](../.harness/README.md).

The harness is a **Bun + TypeScript program** — one module per gate under `.harness/gates/`, shared
code under `.harness/lib/`. File-based gates read the working tree: tracked paths plus untracked,
non-ignored paths that exist, so a pre-commit run scans new deliverables and does not fail on a
pending archive move. The list is walked once per gate run, on the first file-based gate, and shared
by every later file-based gate; a listed file removed since then is skipped, not reported unreadable.
Gates that drive the CLI share one build of `./cmd/passquest` per gate process and per root
(`buildCLI` in `.harness/lib/go.ts`), so a self-test fixture root still gets its own build.
`go vet`, `go build` and `go test` cover `./...` and `./.harness/tools/...`: the go command's
wildcard skips a dot-directory, so the tools `portable-paths` and `local-only` run would otherwise
leave the vet, build, test and network-import graph (`goPackagePatterns` in `.harness/lib/go.ts`).
Decision and rationale:
[`decisions/D-0001-bun-typescript-harness.md`](decisions/D-0001-bun-typescript-harness.md).

CI (`.github/workflows/gate.yml`) runs `bun install --frozen-lockfile` and then
`bun run gate --group <group>` as one job per OS (`ubuntu-latest` and `windows-latest` for CI,
also `macos-latest` when called by `release.yml`)
and gate group: `core` (gates 1–26), `desktop` (27–28), `package` (29) and `self-test` (30), with
fail-fast off. With no argument, `bun run gate` runs all 30 gates in order. Every `bun run gate`,
with or without `--group`, refuses to run unless the workflow matrix is exactly `os` × `group` with
no `include`/`exclude`, lists exactly the groups declared in `.harness/gates/index.ts`, passes each
cell's group through `GATE_GROUP` to `bun run gate --group "$GATE_GROUP"`, and puts every gate in
exactly one group (`.harness/lib/gate-groups.ts`).

On Ubuntu the `desktop`, `package` and `self-test` jobs install WebKitGTK 4.1, xvfb, gnome-keyring
and `desktop-file-utils`, and run inside `dbus-run-session` with an unlocked throwaway keyring; on
Windows those jobs set a 1920×1080 display. macOS uses the login keychain and Windows the Credential
Manager. Every PASS/FAIL/SKIP line ends with the gate's wall time (`[3.2s]`), followed by a
slowest-first timing table. A failed job uploads `gate-output-<os>-<group>`, and `package` uploads
`package-<os>` (7-day retention). A pushed `v*` tag runs this workflow through `release.yml` to
draft a GitHub Release ([`release.md`](release.md)). A green Linux job is not evidence for Windows;
the matrix is the evidence.

## Gates, in order

Exact assertion counts, per-OS pass lines, and historical goal-by-goal re-quotes live in the
corresponding `docs/evidence/00*.md` records (most recently
[`evidence/0023-current-dependencies.md`](evidence/0023-current-dependencies.md)).

| # | Gate | Module | Reading rule |
|---|------|--------|--------------|
| 1 | Typecheck | `.harness/gates/typecheck.ts` | `tsc --noEmit` over root `tsconfig.json` (`.harness/**`) and `desktop/web/tsconfig.json` (DOM types, no Bun types); any diagnostic or missing frontend project fails. Requires `bun install` with committed `bun.lock`. |
| 2 | Format | `.harness/gates/go-checks.ts` | Any listed working-tree `*.go` file fails; fix formatting rather than adding an ignore list. |
| 3 | Vet | `.harness/gates/go-checks.ts` | Any `go vet` diagnostic is a defect, not noise. |
| 4 | Build | `.harness/gates/go-checks.ts` | Must succeed with an empty module cache too (CI proves it). |
| 5 | Test | `.harness/gates/go-test.ts` | No skipped tests (`go test -json` test-level `skip` fails and names the test); failures print the last 12 output lines and the summary lists the 3 slowest packages and 5 slowest top-level tests. `internal/cli`, `internal/store`, `internal/workspace`, `internal/cmdline` and `internal/study/...` run with `t.Parallel()`; tests using `t.Chdir`/`t.Setenv`, real-clock waits, 10 s goroutine watchdogs or SQLite busy-timeout contention stay serial (Q-0012-10). |
| 6 | Tidy | `.harness/gates/go-checks.ts` | Empty `go mod tidy -diff`; a dirty module file means a dependency changed silently. |
| 7 | Index EOL | `.harness/gates/eol.ts` | Verifies `git ls-files --eol` returns `>0` tracked files (fails closed on `0`) and every tracked text file uses `i/lf`. |
| 8 | Lockfile hygiene | `.harness/gates/lockfile-hygiene.ts` | Guards committed JS/TS lockfiles (`bun.lock`) against corporate mirror URLs (`visualstudio.com`, `pkgs.dev.azure.com`, non-npmjs tarballs) and deprecated `sha1-` integrity entries. |
| 9 | Docs links | `.harness/gates/docs-links.ts` | Relative links, images and reference definitions in working-tree markdown must resolve to a real path; link-like text inside code spans and code blocks is ignored. |
| 10 | Install guide | `.harness/gates/install-guide.ts` | Validates `docs/install.md` and `docs/install.zh-CN.md` as one bilingual document (7 pinned `##` sections in matching order, section-scoped facts, quoted app strings checked against source, identical fenced commands and screenshot slots, zh-CN link parity, no removed right-click → Open or `spctl --master-disable`/`--global-disable`, `mygo.json` macOS floor match, README and release-notes links). Also renders `.github/homebrew-cask-template.rb` against both the committed v0.15.0 golden (`.harness/gates/testdata/pass-quest-0.15.0.rb`) and a synthetic version/digest to verify all cask stanzas and `MACOS_DATA_DIRECTORY` parity. |
| 11 | Secrets / sources | `.harness/gates/secrets.ts` | Scans every working-tree text file (no size cap) for credentials, private keys, `.env` files, confidential source files outside the allowlist, and unresolved merge conflict markers (`<<<<<<< `, `\|\|\|\|\|\|\| `, `>>>>>>> `, plus `=======` while unclosed; bare Markdown setext `=======` passes). Prints `file:line`, never the matched secret. |
| 12 | Gitleaks | `.harness/gates/gitleaks.ts` | Runs `gitleaks dir --redact` against `.gitleaks.toml` (optional `SKIP` locally when `gitleaks` is absent; fails closed under `CI=true`). |
| 13 | Local-only CLI | `.harness/gates/local-only.ts` | Bans `net`, `net/http`, `net/rpc` and `net/smtp` across Pass Quest's own packages with one exception: `internal/update` may import `net/http` (imported only by `internal/desktop` and `cmd/passquest-desktop`), and its non-test Go files must hold only the pinned `api.github.com` release-check endpoint and release-page prefix (`.harness/tools/urllits`, `.harness/lib/update-endpoint.ts`). `./cmd/passquest` transitive `.Deps` must exclude `net/http`, `net/rpc`, `net/smtp` and `internal/update` (transitive `net` from pure-Go SQLite is never called). Also scans `cmd/`, `internal/`, `desktop/web/` and `internal/desktop/web/` for confidential markers and enforces direct-import module boundaries (`BOUNDARIES`, per [`conventions.md`](conventions.md)). |
| 14 | Frontend baseline | `.harness/gates/frontend-baseline.ts` | Pins `desktop/web/tsconfig.json` (`target: "ES2024"`, `lib: ["ES2024","DOM","DOM.Iterable"]`) and requires `desktop/web/README.md` to document both. Scans working-tree `desktop/web/**` and a fresh `bundleFrontend` output for vendor-prefixed constructs (`-webkit-`, `-moz-`, `-ms-`) against `.harness/waivers/frontend-baseline-allow.json`; every source-side allowlist entry must fire, and any unallowlisted source or bundled construct fails. |
| 15 | Baseline integrity | `.harness/gates/baseline.ts` | Verifies the committed page-linked baseline keeps 165 pages (22 native, 143 OCR), exact manifest page set 1..165, matching byte and non-space character counts (`source.CountNonSpace`), strict UTF-8, `unreviewed` in the README, and zero references to `data/baselines` in Go tests or `testdata/`. |
| 16 | Import smoke | `.harness/gates/import-smoke.ts` | Drives the real CLI on a damaged redistributable fixture: unreviewed pages and unmapped answers are visible, practice is refused until reviewed, pre-answer JSON hides the key, an attempt survives into a second process's report, and the SQLite file is `0600` on POSIX (mode check skipped on Windows). |
| 17 | Tactic smoke | `.harness/gates/tactic-smoke.ts` | Drives `tactic list/show`, guided and independent awaiting/answer pairs, and `report --json`: verifies lesson fields, key hiding, assisted vs. independent guidance and report counts, exit 2 on exhausted independent material, and guided pre-answer exposure/resume rules. |
| 18 | Adaptive smoke | `.harness/gates/adaptive-smoke.ts` | Drives `skill list/show`, `skill practice`, and `next --json`: verifies empty-state selection, `insufficient` → `supported` evidence transitions, revisit vs. transfer, exhaustion fallback across skills to `review`, `--db` preservation, assisted re-exposure, reopen byte-identity, unknown-skill exit 2, and unclassified sample attempts. |
| 19 | Tutor smoke | `.harness/gates/tutor-smoke.ts` | Drives the real CLI and Node tutor host against a loopback stub across both wire formats (`chat` completions and `responses`, including `note propose --refine`): verifies send-free `tutor preview`, verbatim request SHA-256 matching, consent grant/revoke gating, attempt-report immutability, typed failure recording, prompt/response code-point bounds, credential redaction, and daily budget enforcement. |
| 20 | Agent smoke | `.harness/gates/agent-smoke.ts` | Drives the real CLI and Pi Durable host against a loopback SSE stub across 11 scenarios × 4 passes (source host and staged bundle × chat completions and Responses endpoints): verifies two-step brief execution, timeout recovery, fault-injected effect reconciliation, concurrent-resume refusal and cancellation, typed failure mapping (`needs_action`, `failed`/`no_steps`), offline practice with Node absent, cross-run isolation, IPv6 loopback, and `0600` store/heartbeat permissions on POSIX. Optional `PASSQUEST_AGENT_SMOKE_DUMP=<dir>` writes each pass's stub-recorded provider request bodies. |
| 21 | Note smoke | `.harness/gates/note-smoke.ts` | Drives the real CLI and Anki host against a loopback AnkiConnect stub: verifies drafting, consent gating, key hiding, accept/revision idempotency, HTML/TSV export, v1/v2 card model pinning and in-place upgrade, `deck_mismatch` read-back (`notesInfo`/`cardsInfo`, exit 3), conflict handling (`--force`), offline queueing/drain, `model_customized`/`model_mismatch` recovery, and host loopback validation. |
| 22 | Find smoke | `.harness/gates/find-smoke.ts` | Drives the real CLI and search host against a loopback stub: verifies intent derivation, zero network activity without an endpoint (checked via stub and raw TCP accept counters), `nothing_to_find`, plain-HTTP rejection, candidate classification and provenance hashing, request SHA-256 matching, no candidate URL fetches, report/next immutability, rate-limit/daily-budget limits, and typed failure recording. |
| 23 | Assess smoke | `.harness/gates/assess-smoke.ts` | Drives the real CLI on a generated reviewed source: verifies holdout pool accounting (page-level exposure spending siblings), 20-item timed runs, `assessment_active` lockout of `tutor`/`skill`/`find`, hidden annotations during active runs, per-item timeout via delayed stdin, kill/resume marking, mid-run `show` exclusion, and `pass threshold: unknown` with no verdict. Compare refusal and pool floor are covered by Go unit tests in `internal/cli/assess_test.go` (Q-0012-07). |
| 24 | Portable paths | `.harness/gates/portable-paths.ts` → `.harness/tools/pathtypo` | Uses `go/parser` to scan real string literals in working-tree `*.go` files for platform-bound paths (`"/tmp/…"`, `"/Users/…"`, `"C:\\…"`, UNC paths, etc.), reporting `file:line` and value. Genuine string-data fixtures carry `// portable-paths: allow <why>` on the literal's own line. |
| 25 | Provider smoke | `.harness/gates/provider-smoke.ts` | Drives the real CLI and Node tutor host against loopback stubs: verifies temp-registry `model list`, `no_credential` display, `model use` switching without mutating `next`/`report`, `verified`/`failed` timestamps, declared/unverified capability isolation, same-consent single failover, paused-agent model pinning, per-provider call limits, and both chat-completions and Responses (`openai-responses` / custom `…/responses`) probe shapes and mismatch refusals. |
| 26 | Golden contract | `.harness/gates/golden-contract.ts` | Refuses changes to `*golden*` files under `internal/cli/testdata/` unless the same diff updates a contract-bearing doc (`docs/evidence/`, `docs/goals/`, or `docs/decisions/` including `OPEN-QUESTIONS.md`). Diffs against merge base with `origin/main`/`main`/`GITHUB_BASE_REF` (or `PASSQUEST_GOLDEN_BASE`), or `HEAD^1` in shallow CI checkouts; an unresolvable base fails loudly. |
| 27 | Desktop smoke | `.harness/gates/desktop-smoke.ts` | Bundles the frontend, builds the desktop binary once, and drives the real hidden window (`PASSQUEST_DESKTOP_SCRIPT`/`PASSQUEST_DESKTOP_RESULT`) across 15 isolated scenarios with no external network or real credentials: regenerated `mygo.ts` freshness, three-stop `SmokeWindow.Title` read-back (OS HWND `GetWindowTextW` on Windows; MyGo cached title on macOS/Linux — disclosed limit), `--mygo-titlebar-*` room/marker checks, non-blank boot and `window.onerror` probe, zero listening sockets or surviving child processes, mark popover and keyboard practice flows, hint gate, coach/refine loopback calls (including held-request survival across panel close, history, legacy endpoint, consent, typed errors), assessment resume, Anki draft/edit/push/queue and card-frame parity, OS credential store round-trip with zero plaintext leakage, loopback update-check states, mid-item kill recovery, `default-data` live window + CLI sharing on the per-user database, and `titlebar` 880×600 walk across all 7 routes × 2 themes (Ubuntu maximize/restore recorded only under Xvfb, Q-0022-04). |
| 28 | Desktop UX | `.harness/gates/desktop-ux.ts` | Enforces goal 0012's visual and interaction budget (Q-0012-01) via `.harness/lib/ux-page.ts` with an empty allowlist (`.harness/waivers/ux-allow.json`; unused entries fail). Plants 19 defects on the first launch and fails unless all 19 are caught, then audits 24 states (including long imported questions, 50-line Anki cards, 600-char consent titles, 100-item assessment navigators, and Updates row states) × light/dark × zh/en × 1280×800 and 1440×844 (strict `viewport precondition` on every launch): checks `page-error`, overflow, `scroll-without-content`, `unreachable`, coverage, `[data-primary]`/`[data-must-see]` visibility, WCAG AA contrast (including below-the-fold and inputs), font size ≥ 12 px, `.qa-fv` focus indicators and modal focus trapping, Chinese raw-code/ASCII leaks, `TITLEBAR` room/paint/drag-region/strip-clip rules (goal 0022), and emulated motion / reduced-motion transitions (`entry-transition-missing`, with `::backdrop` required only where the engine reports it). Requires a ≥ 1920×1080 display (Xvfb on Linux, resized runner on Windows). |
| 29 | Package smoke | `.harness/gates/package-smoke.ts` | Builds and installs the host platform's package (`.harness/lib/package-build.ts`: NSIS on Windows, `.dmg` on macOS, AppImage with `APPIMAGE_EXTRACT_AND_RUN=1` on Linux) into a temp prefix, first verifying 5-source pinned Node agreement (`mise.toml`, `gate.yml`, both install guides, `.harness/lib/package.ts`). Drives 11 cases (`contents`, `layout`, `study`, `cli-runtime`, `agents`, `brief`, `brief-responses`, `anki`, `upgrade`, `credential`, `broken`) with no `go`/`bun`/`node` on `PATH`: verifies lean `agent/` tree and `THIRD-PARTY-NOTICES.txt`, scans payload for PDFs/SQLite/`.env`/private paths/markers/committed baseline text (normalised + decoded + UTF-16LE-with-BOM rolling hash; project-owned files scanned for secrets), verifies macOS `LSMinimumSystemVersion` matches `mygo.json`, proves data survives relaunch/reinstall and `cli-runtime` shares the per-user DB via the packaged runtime, exercises coach/refine/Anki/durable-brief (chat + Responses)/broken-runtime (`node_unavailable`) flows, tests forward-upgrade reopening from `PREVIOUS_RELEASE_COMMIT` (`.harness/gates/package-smoke/upgrade.ts`) with field-by-field SQLite comparison plus `database_newer` refusal, and cleans up on uninstall. Disclosed limits: no FUSE mount on Linux runners; CI `.dmg` carries no quarantine (Gatekeeper not exercised); same-`user_version` upgrade proves reopen rather than a schema migration step. |
| 30 | Harness self-test | `.harness/gates/self-test.ts` | Runs `bun test ./.harness/tests` in parallel over the runner contract tests, unit invariants, and must-fail/must-pass gate fixtures covering every other gate (29/29). |

Staging checks inside `bun run package` (also run by gate 26) enforce `assertLeanAgentTree`
(`.harness/lib/package.ts`) and — on host-matching targets — verify `node --version` matches the
pinned runtime and the staged durable host answers `status` (`stage: check: …` lines; cross-target
staging logs that the runtime was not run).

Skipped gates print `SKIP` with a reason. A skip is only legitimate for a surface that does not exist
yet; a skip that hides a real surface is a harness defect.

## What CI proves and what it does not

- CI runs the full gate, split into four groups, on Linux and Windows. Tagged releases still run
  all four groups on macOS as well. Platform-specific packaging, WebView or Anki behaviour still
  needs its own runtime evidence; the matrix is not a desktop-app test.
- **Frontend bench** (`.github/workflows/frontend-bench.yml`, `.harness/tools/frontend-bench.ts`) is
  a tool and workflow, not a gate (Q-0019-02): it measures base A vs. head B on `windows-latest`
  (alternating 2 warm-ups + 9 launches per build per metric in visible 1280×800 windows,
  recording user agent and visibility guard) against a noise floor of
  `max(5 ms, 5 % of base median, larger control-pair IQR)` (or `max(5 %, 5 ms)` without a control
  pair). If the same-build control pair reads worse, or a warm-up or measured launch returns fewer
  than 20 frame durations (too few frames to grade), the job discards that attempt and re-measures
  up to twice (3 attempts max within the 60-minute timeout); a readable attempt's `WORSE` verdict is
  final, and all attempts stay in the log and record's `attempts` block. If the attempt that would
  supply the verdict has a short sample, the job fails naming each attempt's outcome and observed
  count, never by lowering the minimum. It compares 7 shot states
  (`today`, `today-dark`, `sheet-open`, `practice-independent`, `feedback-coach`, `settings-row`,
  `report`) with `--mygo-titlebar-*` / `:root[data-titlebar]` metadata and OS/branch-scoped
  `.harness/waivers/frontend-visual-allow.json` filtering (Q-0022-06). Linux runs `--smoke` (renders the 7
  states, records `readyMs`, compares nothing); `--self-check` validates parsers before builds.
  The macOS bench leg is temporarily disabled.
- **Homebrew cask** (`.github/workflows/cask.yml`) renders or updates the tap from a published
  release. `install-guide` (gate 8) pins the rendered cask template byte-for-byte offline. The
  temporarily disabled macOS job installs from the tap, verifies quarantine
  removal, app boot, `brew uninstall --zap` cleanup of bundle and `zap trash:` paths, and runs 3
  mutants (`postflight_steps`, `zap trash:`, `quit:`) proving each assertion catches removal.
- **macOS Keychain upgrade experiment** (`.harness/tools/keychain-experiment.ts`, goal 0018) is a
  tool, not a gate: `arm: [adhoc, self-signed]` × `keychain: [experiment, login]` on `macos-26`
  observes upgrade Keychain prompts. Its workflow (`keychain.yml`) was deleted in the 2026-12-11
  Actions cleanup: four `macos-26` jobs fired on every pull request touching `.harness/lib/**` for a
  parked goal (Q-0000-10), and a future run restores the file from git history. Goal 0018 stays
  parked pending a Developer ID (Q-0018-02…04); `project` is omitted from the matrix until signing
  secrets are configured.
- `.github/workflows/gate.yml` checks out with `fetch-depth: 2` so `HEAD^1` is reachable for
  `golden-contract` in shallow CI clones (a depth-1 clone fails loudly rather than passing silently).
  On a multi-commit push to `main`, depth-2 checks only the tip commit; the pull-request run checked
  the full branch.
- CI is a floor. A merged pull request additionally needs the machine review marker and a local gate
  re-run on the exact head being merged.
- Do not run the full gate chain twice on one commit and call it two proofs. The local run on the
  final tree is the evidence; CI confirms it reproduces from a clean checkout.
- Do not run the import smoke or a benchmark concurrently with the full Go test suite on a
  memory-constrained host; the Go toolchain parallelises packages by default.

## Growth policy

Add a gate when, and only when, a real failure mode exists that the current set cannot see:

| New surface | Gate it should bring |
|---|---|
| JSON/CLI protocol or persisted schema | golden-file or schema test, and a migration test from the previous version |
| Local practice CLI | first-party import scan for network packages and confidential markers (`local-only.ts`) |
| Import / OCR | fixture-based test with a deliberately damaged input, plus an explicit "unverified" state assertion (`import-smoke.ts` and Go tests) |
| Scoring tactic / assisted evidence | guided/independent smoke with key hiding, stage gating and an assisted-vs-independent report split (`tactic-smoke.ts`) |
| Adaptive selection / skill evidence | recommendation smoke separating recorded evidence from inference, with passage re-exposure, hints, revisits and reopen stability (`adaptive-smoke.ts`) |
| Private source baseline | provenance/manifest integrity and test/fixture isolation (`baseline.ts`) |
| Provider call | recorded-fixture test with the network disabled; a failure path that cannot corrupt attempts (`tutor-smoke.ts`, plus Go prompt/consent/store tests) |
| Durable agent / Pi runtime | real host restart, pause/resume, cancellation and reconciliation of a retried effect (`agent-smoke.ts`, plus Go packet/store/CLI tests) |
| Anki integration | fake AnkiConnect server test (idempotency, conflict, offline queue, read-back of the deck a card reached) — never a real deck |
| Desktop shell | a hidden-window launch that fails on a blank window and drives real flows through the page; screenshots alone are not evidence (`desktop-smoke.ts`) |
| Visual and interaction quality | in-window measurement per route × theme × language × size against an allowlist that only shrinks, with planted-defect probes on every run (`desktop-ux.ts`) |
| Installable package | the platform's own package installed into a temp prefix and the installed app driven with no developer tool on `PATH`, whose per-user data must outlive a relaunch and a reinstall (`package-smoke.ts`) |

Rules for the harness itself:

- A check that always passes is worse than no check: it converts an unknown into a false green.
  Delete it, or give it an input that must fail: a case in `.harness/gates/self-test/<gate module>.cases.ts`
  listed in `brokenCases()` in `.harness/gates/self-test.ts`.
- A check that depends on a network call belongs in CI only if the call is deterministic; otherwise
  record the fixture.
- Keep gate output short and numeric: counts, exit codes, paths.
- New checks are TypeScript gate modules sharing `.harness/lib/`; never another `scripts/*.sh` or
  `scripts/*.py` one-off. Duplicate logic between gates is a harness defect.

## Environment

- Toolchain is pinned by `mise.toml` (Go, Node, Bun). A contributor without mise needs matching Go,
  Node and Bun on `PATH`; `python3` and a POSIX shell are not required. Node runs the product's
  four agent hosts (tutor, search, Anki, Pi Durable) and the smokes that drive them; the rest of the
  CLI and all local practice tests stay Go-only. Packages bundle their own pinned Node.
- `tutor-smoke`, `find-smoke` and `agent-smoke` start loopback stubs in the gate process. They make no
  external network call and use a generated credential that exists only in the gate's memory.
- `agent-smoke` also runs the real Node + Pi Durable runtime against a temporary Pi SQLite file. It
  needs the workspace dependencies installed; a missing `node_modules` fails the gate rather than
  silently skipping the runtime.
- `bun install` installs the harness dev dependencies (TypeScript, Bun types, `@types/mdast`, and
  `remark-parse` / `unified` for `docs-links`) plus the pinned Pi Durable workspace under `agent/`;
  `bun.lock` is committed so the install is reproducible. CI runs the same install before the gate.
- The Windows package smoke refuses to install (after its build, before the installer runs) while
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.github.wxxb789.passquest` registers an
  install outside its temp tree, or while `Pass Quest.lnk` (the name MyGo's `shortcutName()` builds)
  exists in the `Programs` or `Desktop` shell folder — a real Pass Quest install on the machine must
  be uninstalled first. Its own install is removed on every exit path the gate controls; a run killed
  from outside (Ctrl-C, a job timeout) can leave it registered, and the next run then refuses until
  that copy is uninstalled.
- Private material lives under `data/private/`, `data/local/`, `local-data/`, or `.passquest/`
  (gitignored). Nothing there may be copied into `testdata/`.
