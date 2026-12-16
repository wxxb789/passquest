# Harness

One command tells a human, an agent or CI whether the tree passes:

```bash
bun run gate
```

`package.json` holds only the pointer; `.harness/gate.ts` is the definition. It resolves the
repository root from its own file, runs the `.harness/gates/index.ts` registry in declared order and
reports one verdict. `package.json`'s `desktop:build` and `package` entries are the two packaging
entrypoints; they call the same `lib/desktop.ts` and `lib/package-build.ts` sequence the gates drive,
so the build order has one owner. Rationale, gate-by-gate reading rules and the evidence trail:
[`../docs/harness.md`](../docs/harness.md).

## Layout

```text
.harness/
  gate.ts          runner: root, registry, dispatch, --list, --json, timing, exit codes
  gates/           gate modules; index.ts is the registry and CI groups
  gates/self-test/ must-fail and must-pass gate fixtures
  tests/           bun:test self-test suite (runner, units, core & desktop gate suites)
  lib/             process, git walk, links, package and desktop plumbing
  tools/           Go (pathtypo, urllits) and Bun (cask, bench, keychain) tools
  waivers/         typed committed allowlists (stale entries fail closed)
```

No package ships `.harness/`: packaging copies only enumerated product paths.

## Groups

`bun run gate [--group <name>] [--list] [--json]` runs one group or all 31 gates.

| group | gates |
|---|---|
| `core` | typecheck, Go checks, EOL, lockfile hygiene, LOC guard, docs, secrets/gitleaks, smokes (1–27) |
| `desktop` | desktop smoke, desktop UX (28–29) |
| `package` | package smoke (30) |
| `self-test` | harness self-test via `bun test ./.harness/tests` (31) |

Every run first proves the workflow matrix is exactly `os` × `group` with no `include`/`exclude`,
lists exactly the declared groups once each, and passes each cell's group through `GATE_GROUP`
(`lib/gate-groups.ts`), so a gate cannot drop out of CI.

## Statuses and exit codes

`PASS`, `FAIL`, `SKIP`, and `BOUNDARY` per gate; `GATE: PASS`, `GATE: PASS (partial: …)` (optional
skips only, with ≥1 executed gate), or `GATE: FAIL` last, after slowest-first timing. Required
gates returning `SKIP`/`BOUNDARY` and zero-executed runs fail closed. Exit `0` pass, `1` check
failure, `2` usage/setup error on stderr. `--json` emits `schema_version: 1`.

## Tools and platform limits

`go vet`, `go build` and `go test` cover `./...` and `./.harness/tools/...`: the go command's
wildcard skips a dot-directory, so the tools the `portable-paths` and `local-only` gates run stay in
the vet, build, test and network-import graph (`lib/go.ts`, `goPackagePatterns`).

`desktop`, `package` and `self-test` need a real display; on Linux they also need a Secret Service,
so the workflow runs them under `dbus-run-session` with a throwaway keyring. The AppImage path is
Linux-only. A green Linux job is not Windows or macOS evidence: the matrix is the evidence.

Dependencies come from `bun.lock` (TypeScript, Bun types, `@types/mdast`, `remark-parse`, `unified`);
CI runs `bun install --frozen-lockfile` before the gate.

Conventions, uncertainty protocol and the decision record: [`../docs/conventions.md`](../docs/conventions.md),
[`../docs/decisions/D-0001-bun-typescript-harness.md`](../docs/decisions/D-0001-bun-typescript-harness.md).
