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
  gate.ts                     runner: root, registry, dispatch, timing, exit code
  gates/                      one module per gate; index.ts is the registry and groups
  gates/self-test/            each gate's must-fail and must-pass cases
  gates/testdata/             the pinned cask golden
  lib/                        process, git walk, links, package and desktop plumbing
  tools/                      Go (pathtypo, urllits) and Bun (cask, bench, keychain) tools
  ux-allow.json               visual allowlist; empty, and an entry matching nothing fails
  frontend-visual-allow.json  bench allowlist; empty, and an entry matching nothing fails
```

No package ships `.harness/`: packaging copies only enumerated product paths.

## Groups

`bun run gate --group <name>` runs one CI job's share; no argument runs all 27 gates.

| group | gates |
|---|---|
| `core` | typecheck through provider smoke and golden contract (1–23) |
| `desktop` | desktop smoke, desktop UX (24–25) |
| `package` | package smoke (26) |
| `self-test` | harness self-test (27) |

Every run first proves the workflow matrix is exactly `os` × `group` with no `include`/`exclude`,
lists exactly the declared groups once each, and passes each cell's group through `GATE_GROUP`
(`lib/gate-groups.ts`), so a gate cannot drop out of CI.

## Statuses and exit codes

`PASS`, `FAIL` and `SKIP` per gate; `GATE: PASS` or `GATE: FAIL` last, after a slowest-first timing
table. Exit `0` when every selected gate passed, `1` when one failed or the invocation was refused
(unknown group, extra argument), so a typo never looks green.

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
