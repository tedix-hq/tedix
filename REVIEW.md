# Reviewing a change to Tedix

How a coding agent reviews a change in this repository. For giving feedback
on Tedix as a product, use `AGENT-REVIEW.md` instead.

## Check first

1. **Does it do what the Work Item asks?** Read the item's accepted outcome,
   then the diff. A change that passes every check but misses the outcome is
   the most expensive defect to find later.
2. **What verifies the change?** Check the targeted evidence and the
   applicable static checks. Ask for broader validation only when the change
   has a concrete risk the current evidence leaves open.
3. **Who can call it?** New or changed API procedures need both permission
   and API-key scope guards, and a record fetched by a caller-supplied id must
   be bound to the caller's organization. `scripts/lint-authz.ts` checks the
   common shapes; review anything it lists as hand-rolled or exempt.
4. **Does each added test earn its cost?** Ask what consequential failure it
   catches, why existing checks miss it, and whether a narrower case or an
   existing test file would suffice. Missing tests are actionable when they
   leave a named risk without adequate verification.

5. **Can both kinds of chat do it?** For a changed user action, check how the
   workspace agent and a named tedi discover and perform it with equivalent
   permissions. Flag missing access or a bypass. For human-only decisions,
   check the handoff and that the agent cannot approve itself.

## Rules with one enforcement point

Each rule below is checked by code. If the check passes, do not flag the
rule; if a change edits the check, its baseline or its exception list, review
that edit closely.

| Rule                                                                  | Enforced by                                                                                          |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Database access lives in `@tedix/db/queries/<domain>`                 | `scripts/lint-db-access.ts`, with approved exceptions in `scripts/db-access-exceptions.json`         |
| Procedures come from `implement(contract)` over `@tedix/api-contract` | TypeScript, and `apps/api/src/rpc/routers/contract-parity.test.ts` for the three router registries   |
| `db.batch()`, never `db.transaction()`, on D1                         | `scripts/check-package-boundaries.ts`, and the D1 test facade in `packages/db/src/test/d1-facade.ts` |
| Every selected column has a unique output name                        | `scripts/lint-d1.ts`, and the same D1 test facade at runtime                                         |

All four scripts run in `bun run lint:repo`. The transaction ban covers D1
code only: `.transaction()` is correct in Durable Object SQLite
(`durable-sqlite`). For duplicate columns, the fix is `prefixedColumns()` or an explicit alias.

Not covered by any check: a Zod schema written inline in a router, or a
contract-shaped helper outside `packages/api-contract/src/`. Flag those by
reading; `apps/api/AGENTS.md` marks contract-first as advisory.

## Do not flag

- Formatting. No gate checks it; `bun run format <files>` fixes it forward.
- Router length or bundle size. `apps/api/AGENTS.md` sets no ceilings.
- A Drizzle import or raw D1 SQL in a file listed in
  `scripts/db-access-exceptions.json`. The list records why.
- Existing entries in a lint baseline that the change does not touch. A
  gate with a baseline fails on new findings by itself.
- Style preferences, renames and refactors outside the Work Item's scope.
  File them as a follow-up Work Item if they matter.

## Report

Give each finding a file, a concrete failure (input, state, wrong result)
and a suggested fix. Say what you checked and what you could not verify.
Post the review on the Work Item, not as a GitHub issue or pull request.
