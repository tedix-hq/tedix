# AGENTS.md — Database Package Rules

These rules apply to `packages/db`. Read `packages/db/README.md`, then the
owning schema, query module and tests before changing persistence behavior.

## Ownership

- This package owns the core Postgres schema, SQLite store schemas,
  Drizzle client factories, relations, query statements, and persistence
  result types.
- Applications own authentication, input validation, orchestration, and API
  contract normalization. Do not construct transport objects in query modules.
- Direct D1 access is allowed only for the exact checked owners in
  `scripts/db-access-exceptions.json`. Drizzle's bound `sql` template inside a
  query owner is not direct-D1 access.

## Layout And Imports

- A small domain uses `src/queries/<domain>.ts`.
- A domain with independent capabilities uses leaf files under
  `src/queries/<domain>/<capability>.ts`.
- Do not create `queries/index.ts`, a domain `index.ts`, or a sibling facade
  that re-exports query files. Consumers import the exact leaf subpath.
- Schema files are grouped by relational domain under `src/schema`. Every
  model must be exported through a Drizzle Kit schema input. A table needs a
  Relations v2 definition only when it is queried through `db.query.*`.
- Use direct schema imports in leaf modules. The whole-schema surface exists
  for Drizzle initialization and genuinely aggregate schema work.

## Query Contract

- Query functions take the narrowest package client first: `DbClient` when they use Relations v2 (`db.query.*`), otherwise
  `DbQueryClient` for Core API builders. Applications must create either client
  with the matching `@tedix/db` factory; they do not initialize Drizzle locally.
  Keep tenant scope, ordering, pagination, chunking, and database result types
  inside the query owner.
- Prefer typed builders and Relations v2. Use bound `sql` expressions when the
  builder cannot express the operation clearly.
- Use `build<Action>Statement()` for an unexecuted statement intended for
  `db.batch()` composition.
- A batch is one transaction. Every statement must be constructible before
  execution; application branching cannot occur between statements.

<!-- codex:rule slug=no-d1-transaction level=MUST owner=database state=advisory -->

- Never call `db.transaction()`. D1 rejects it, and core uses `db.batch()` for
  one round trip. Use a preconstructed batch, one
  conditional/CAS statement, constraint-conflict handling, or a serialized
  DO/Workflow coordinator as the operation requires.
- Every joined SQL output name must be unique. Batch results and raw `all`/`get`
  reads can be object rows, which collapse duplicate names before Drizzle maps
  them. Use `prefixedColumns()` or an explicit alias.
- Use `getColumns()`; `getTableColumns()` is deprecated in Drizzle v1.
- Never run a heavy ad-hoc query against the production primary, including
  while you investigate an incident. Run `EXPLAIN` (`EXPLAIN QUERY PLAN` on
  D1) before any remote read. For the logs databases, use D1's query dataset and audit log to trace load instead of scanning
  tables (see `docs/engineering/platform/observability.md`).

## Types And Names

- SQL identifiers are snake_case; TypeScript table and column properties are
  camelCase. Preserve existing physical index names unless a real schema change
  requires migration; naming-only D1 migrations are not cleanup.
- Infer table rows and inserts from `$inferSelect` and `$inferInsert`. Do not
  hand-copy a table shape.
- Name raw table types `<Entity>Row` / `New<Entity>Row` when a transport type of
  the same entity exists. Query-specific projections use `<Operation>Result`.
- Name required query inputs `<Operation>Params`; reserve `Options` for optional
  behavior such as pagination, ordering, or feature switches.
- Persisted JSON uses an explicit domain/contract type. Truly open JSON uses
  `Record<string, JsonValue>`, never `Record<string, unknown>`.
- Use validators from `drizzle-orm/zod`; do not add the standalone
  `drizzle-zod` package.

## Validation

- Migration history is append-only. Wrangler reads
  `drizzle/*/migration.sql` directly and records that relative path in
  `tedix_drizzle_migrations`; never rename, reorder, remove, or edit an entry
  already recorded in `migration-integrity.json`.
- Generate with `db:migrate:generate`; do not hand-create a timestamp or invoke
  download-on-demand Drizzle/Wrangler binaries. `db:migrate:check` must pass the
  Drizzle history gate and the chain rehearsal, which replays only the pending
  remainder on top of a digest-verified snapshot when a cache is configured and
  otherwise replays from an empty D1.
- Live migrations are separate operator work, not local development. Use the
  authorized installation release procedure, capture its recovery point, and
  verify the target ledger and schema. Never infer a database target from an
  example or use a direct apply to bypass the release procedure.

Use the existing database fixture to exercise queries whose behavior
depends on tenant scope, write semantics, or result ordering. Exercise core
batches on Postgres. Reserve the D1 facade for separate SQLite stores.
Never point a migration, test or recovery command at the old shared D1 database.

The core Postgres schema is authored in `src/schema-pg/core.ts`; edit it
directly. For a schema change run
`bun run db:migrate:generate -- --name <change>` (add `--custom` for a data
change), review the generated `drizzle-pg/` SQL, and commit it with the
refreshed core-copy bundle and API migration manifest the same command
writes. Import core tables from `src/schema-pg/core.ts` and SQL helpers from
`src/core-store/pg-sql.ts`; no helper picks a table or dialect at runtime.
A table that retention copies to the logs database
(`src/queries/d1-retention-tables.ts`) also needs the column on its SQLite
table in `src/schema`; `src/queries/d1-retention.test.ts` checks this. Run
`bun run db:migrate:check` before pushing.
