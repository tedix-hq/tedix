---
summary: "scripts/ contributor guide: what the repo gates check, how to run them, and how to add or change one"
read_when:
  - Touching any scripts/lint-*.ts, scripts/check-*.ts, or a scripts/*.json baseline
  - Adding a new root-level script or a new repo gate
title: "scripts/ guide"
---

# scripts/ Guide

Root rules live in `/AGENTS.md`. This directory holds the repo gates, their
baselines, and dev/CI tooling. A red gate is fixed at the cause, never by
relaxing the gate.

## Gates

| Gate                                                 | Checks                                                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `check-package-boundaries.ts`                        | Tracked-path hygiene, the D1 transaction ban, DB/model boundary, tsconfigs                                                 |
| `check-package-exports.ts`                           | `package.json#exports` targets exist; imports use exported subpaths; Vite/Vitest imports use `vite-plus`                   |
| `lint-import-cycles.ts` (+ `import-cycle-policy.ts`) | No circular imports                                                                                                        |
| `lint-db-access.ts`                                  | D1 access stays in `packages/db` or a listed storage owner                                                                 |
| `lint-d1.ts`                                         | Duplicate output columns and unbounded `inArray` parameters                                                                |
| `lint-remote-d1.ts`                                  | Remote D1 calls route through `scripts/lib/remote-d1.ts`, which records the actor                                          |
| `lint-do-jurisdiction.ts`                            | Durable Object addressing goes through `@tedix/worker-kit/durable-objects`                                                 |
| `lint-tool-class.ts`                                 | Every tool declares a write class and, unless it only reads, a risk tier                                                   |
| `lint-agent-names.ts`                                | The CLI runner uses adapter capabilities, not agent names                                                                  |
| `lint-authz.ts`                                      | Two-plane authorization coverage and tenant scope in `apps/api` routers                                                    |
| `lint-worker-route-authz.ts`                         | Every Worker HTTP route is guarded or annotated public                                                                     |
| `lint-wrangler.ts`                                   | Both Worker config forms: secrets, DO migrations, crons, SSRF flag, env parity                                             |
| `lint-contracts.ts`                                  | Contract naming/JSON conventions; collection-read inputs reject unknown keys                                               |
| `report-unused-endpoints.ts`                         | Report only, never a gate: public (non-`internal`) contract keys with no caller in OS, CLI or desktop                      |
| `lint-kumo.ts`, `lint-os.ts`                         | Tedix OS design tokens, Kumo adapters, query-key namespace; WebMCP tool modules never register admission or approval tools |
| `lint-loader-sandbox.ts`                             | Every Worker Loader site sets its sandbox policy explicitly                                                                |
| `lint-public-quality.ts`                             | No developer paths or private links; no tenant, host or model literals in source (rules in `public-quality-rules.json`)    |

Each script's header states its rule. Run one directly, e.g. `bun scripts/lint-d1.ts`;
run them all with `bun run lint:repo` (`lint-repo.ts`, which runs them in parallel and
reports every failure; add new gates there), which must stay offline. Gates print findings
and exit 0 by default; `--strict` (what `lint:repo` uses) exits 1 on errors.

The demo identity gate (`lint-demo-identities.ts`) scans sample packs, seeders,
fixtures, tests, snapshots, examples and public docs. Known private identities
are stored only as SHA-256 hashes in `demo-identity-hashes.json`, with their
word counts. To add a name, normalize it with Unicode NFKC, lowercase it,
extract Unicode letter/number tokens, join them with single spaces and hash
that UTF-8 string. Keep the original names outside this public repository,
including test cases and commit messages. Findings print locations only.

## Baselines

- `contract-input-strictness-baseline.json`, `public-quality-baseline.json` and
  `agent-names-baseline.json` record existing debt. They may only shrink: remove an entry when you fix it,
  and never add one to go green. Refresh with `--update-baseline`.
- Import cycles have no baseline: every workspace must stay at zero.
- `db-access-exceptions.json` lists the approved storage owners, each with its
  plane, binding, and responsibility. Unlisted or stale owners fail.
- The other gates have no baseline: fix the finding or add the script's typed,
  reasoned exemption.

## Type-check slots

Every `type-check*` script starts `tsc` through `dev/tsc-slot.py`, which waits
until the computer has memory for it; `lint:repo` refuses a bare `tsc`. The
slots are kernel locks in `/tmp/tedix-type-check-slots`, shared by every
checkout, and `tsc` holds its own, so a killed check leaves nothing to clean
up. `dev/push-timeout.py` adds the time spent waiting to its limits.

## Adding or changing a gate

- Keep analysis in pure functions and let a thin runner own I/O and exit
  codes.
- Use `bun test <file>` or `bun run test:run <file>` for focused script tests.
  `bun run test:scripts`, or `bun run test:run` with no file, runs the script
  suite.
- Opt new code into type checking through `scripts/tsconfig.json`'s `include`
  list (`bun run type-check:scripts`).
- Changing what a gate enforces is its own stated change, never a side effect
  of the change it would have blocked.
- Domain scripts go in a subdirectory (`ci/`, `docs/`, `oss/`, ...); the root is
  for repo-wide gates and dev orchestration.
