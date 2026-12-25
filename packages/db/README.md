# @tedix/db

**Shared database layer** for Drizzle schemas, types, and queries.

## Overview

This package is the **database layer** for Tedix. It provides Drizzle schemas,
query functions, and database types. It is certified against the exactly pinned
Drizzle v1 prerelease `drizzle-orm@1.0.0-rc.6` and matching
`drizzle-kit@1.0.0-rc.6`; upgrade them together and rerun the D1, relation,
migration, and package gates.

```
┌─────────────────────────────────────────────────────────────┐
│  packages/db (Database Layer)                                │
│  SOURCE OF TRUTH: Drizzle schemas, DB types, relations      │
│  ├── Schema definitions (Drizzle ORM)                       │
│  ├── Query functions (CRUD operations)                      │
│  ├── Inferred types (typeof table.$inferSelect)            │
│  └── Database client factory                                │
│  CONSUMERS:                                                  │
│  ├── apps/api — Primary consumer (client + query helpers)   │
│  └── approved Worker storage owners                         │
└──────────────────────────┬──────────────────────────────────┘
                           │ imports
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  packages/api-contract (API Layer - PUBLIC)                  │
│  SOURCE OF TRUTH: API schemas, shared types, contracts      │
│  CONSUMERS: All apps (api, os, mcp, widget)                 │
└─────────────────────────────────────────────────────────────┘
```

Key principles:

- `apps/api` is the primary consumer. Application code calls direct query leaf
  modules and does not build shared-D1 statements inline.
- Split domains use `@tedix/db/queries/<domain>/<capability>`; there are no
  query barrels or aggregation facades.
- Query modules return persistence rows or computed database results. The
  owning application normalizes them to API contracts.
- Other Worker access is deliberately narrow and enforced by repository
  boundary checks: [import restrictions](../../vite.config.ts)
  govern module access, while the [DB access checker](../../scripts/lint-db-access.ts)
  and [storage-owner manifest](../../scripts/db-access-exceptions.json)
  govern statement and raw-D1 ownership.
- Wrangler consumes Drizzle's timestamped migration directories directly; the
  append-only integrity manifest pins every applied path and SQL digest.
- Core Postgres tables are authored in `src/schema-pg/`; the shared D1
  tables in `src/schema/` keep their D1 consumers until they are retired.
- Canonical Tedix principals map to external identity providers through exact
  issuer/subject tuples in `principal_identities`; provider subjects are never
  used as authority without that binding.

### Bounded Work delegation

Work admission checks the lane policy in `metadata.laneExecution` together with
the Work Item's `delegation_depth` and `max_attempts` columns against the actual
parent chain.
The first Work with a lane policy starts at depth zero, even under an ordinary
epic. Its descendants must keep a valid policy, the same maker pool, all shared
resource and budget references, and limits at least as strict as their parent.
Maker, verification and closure roles may differ. Missing, cyclic,
cross-organization or oversized ancestry is held for evaluation.

Children filed by an admitted Attempt inherit the parent's Work budget
envelopes and share its root attempt allowance. Organization metadata
`workDelegation` sets the approval mode. The inherited lane policy sets depth,
descendant and attempt limits; without a policy the platform defaults are
depth 3, 12 descendants and 20 attempts. Auto mode accepts these children on creation; other modes
leave them proposed. Creation-time predecessors keep children queued until
the dependencies finish, and settlement reports back to the parent's Work
and Attempt. Reservations bound admission allowance; they do
not establish actual provider billing or independent verification.

## Usage

### Core store migration

`createCoreStore(env)` from `@tedix/db/core-store/client` selects D1 unless
`CORE_STORE` is explicitly `"postgres"`. Existing D1 factories and sessions
keep their behavior. The Postgres branch requires `CORE_HYPERDRIVE`, or on a self-hosted
installation without Hyperdrive the secret `CORE_DATABASE_URL`, read only
when `CORE_HYPERDRIVE` is absent (`CORE_DATABASE_CACHED_URL` optionally names a
replica for stale-tolerant reads; unset reads use the primary), and creates
one node-postgres pool per request (at most 3 connections, one round trip per
query or atomic batch); call `close()` after the request's queries.
Provision that core Hyperdrive with query caching disabled
(`caching.disabled: true`). Its connection string comes only from the binding.
`withCachedCoreRead` sends a read to the cached binding or replica. Cache
retention, revalidation and replica lag can all delay visibility of a write.
Use it only for display reads that can tolerate stale results. Keep
authorization, leases, budgets, policy and reads that must see a write on
the primary.
This package does not provision bindings or deploy live config.

```typescript
import { createCoreStore } from "@tedix/db/core-store/client";

const core = createCoreStore(env);
try {
	// Pass core.db to query owners whose Postgres port is complete.
} finally {
	await core.close();
}
```

A ported query selects each physical table with `coreTable(db, d1Table)`.
The shared row and insert types stay at the query boundary; native Pg builders
use the authored pg-core table at runtime. Await builders and use explicit
`.returning()` projections. Raw `db.all`, `get`, `values`, and `run` have
compatible result wrappers. D1-specific builder methods and raw `$client` SQL
belong to the owning lane's port. Both Postgres drivers use the complete
Relations v2 graph generated from the shared domain definitions. After changing
`src/schema/relations.ts` or its parts, run
`bun run --cwd packages/db db:pg:relations` and format the generated
`src/schema-pg/relations.ts`. This provides `db.query` relationships; embedded
SQLite SQL in filters or extras still needs its owning lane's dialect port.

`@tedix/db/core-store/dialect` contains JSON reads/writes, epoch and timestamp
expressions, ASCII-folding LIKE, substring matching, boolean values and
`changedRows(returnedRows)`. JSON paths are arrays of object keys. Use typed
JSON reads for number and boolean filters. Use the builders' common
`.onConflictDoUpdate({ target, set })` and `.returning()` APIs for upserts and
write receipts; count returned rows instead of reading connection-local
`changes()`. `anyIds(db, column, ids)` binds one `text[]` for `= ANY(...)` on
Postgres and one JSON set on D1, including an empty set.

`db.batch([...])` prepares all statements before execution. The Postgres
adapter uses postgres.js 4's native batch: one protocol Sync, ordered results,
and one implicit transaction. Any failure rolls back the batch. Keep dependent
writes together and construct their conditions in SQL. PGlite uses the same
result mapper with an in-memory transaction; it does not measure network trips.

Raw `db.run(statement)`, `all`, `get`, and `values` are lazy statements too:
construct them without awaiting, then include them alongside builders in
`db.batch([...])`. Awaiting a raw statement directly executes it as a singleton
batch. Use bound `sql` parameters; the native Postgres dialect emits `$1`, `$2`,
and so on. `all` returns object rows, `get` returns the first row or `undefined`,
and `values` preserves SQL column order as arrays. `all` and `get` also accept
`"arrays"` mode. `run` returns `success`, raw `RETURNING` rows in `results`, and
`meta.changes`. SQLite SQL still needs the owning lane's dialect rewrite.

### Changing the core Postgres schema

`src/schema-pg/core.ts` (with `src/schema-pg/runner-policy.ts`) is the
authored core Postgres schema. Edit its `pgTable` definitions directly: they
declare every column, check, unique and foreign key constraint, partial and
expression index, the `billing_cost_rollups_id_seq` sequence and the
`catalog`, `archive_lake` and `kernel_archive_pilot` schemas that the
`drizzle-pg/` migrations create. Tables from `src/schema/catalog.ts`,
`src/schema/catalog-mcp.ts`, and `src/schema/catalog-sync.ts` live in the
Postgres `catalog` schema; other core tables stay in `public`. Triggers,
trigger functions and the few other objects Drizzle cannot declare stay owned
by their migrations; the comment at the top of `core.ts` lists them.

Then run, from the repository root:

```sh
bun run --cwd packages/db db:migrate:generate -- --name <change>
# A data change (backfill, row fix) with no schema change:
bun run --cwd packages/db db:migrate:generate -- --name <change> --custom
```

This writes the next `drizzle-pg/<timestamp>_<change>/` migration and its
snapshot, then refreshes the core-copy bundle
(`apps/core-copy/src/migrations.generated.ts`) and the API's list of required
migrations (`apps/api/src/core-schema-migrations.generated.ts`). `--custom`
writes an empty migration for you to fill in. `--hints '<json>'` answers
Drizzle's rename questions. Review the SQL, and give each
`CREATE INDEX CONCURRENTLY` its own `--> statement-breakpoint` chunk (see
below). Commit the schema, migration and both generated files together; Ship
applies the migration before it deploys the API that needs it.
`drizzle-pg.config.ts` reads only `src/schema-pg` and writes `drizzle-pg/`; it
loads no environment files and has no connection credentials, so generation
never opens a database.

`bun run db:schema:check` fails when `core.ts` and the latest drizzle-pg
snapshot differ, so a schema edit cannot land without its migration.
`src/schema-pg/core.test.ts` fails when a table that also exists in the shared
D1 schema has a different name, column key or physical column on either side:
`coreTable` swaps one for the other at runtime.

Until Work 6e276c7e retires the shared D1 schema, a change to a table both
stores share also goes into `src/schema`. The same `db:migrate:generate`
then writes the matching D1 migration in `drizzle/` (`--d1-hints` answers
D1 rename questions); record it with
`bun scripts/migration-integrity.ts --write`. A Postgres-only change leaves
`drizzle/` untouched. D1 migration history stays append-only.

The Postgres ledger is `core_copy_migrations`: the migration runner in
`scripts/db/pg-migrations` (Ship calls it through the core-copy Worker's POST
`/schema`; the self-host install calls it directly) applies pending
`drizzle-pg` migrations in name order and records each name with the SHA-256
of its file. Ship applies them before it deploys the API that needs them.
How the runner applies a file:

- A plain file runs in one transaction together with its ledger row.
- A file that is one `BEGIN; … COMMIT;` block runs the same way: the runner
  uses that block as its transaction.
- A file with `CREATE INDEX CONCURRENTLY` or `DROP INDEX CONCURRENTLY` runs
  step by step. Give each such statement its own `--> statement-breakpoint`
  chunk. Other chunks commit with a row in `core_copy_migration_steps`, so a
  rerun skips finished steps. The runner records the start of each concurrent
  index build and checks the index in PostgreSQL before recording completion.
  A file whose chunks must commit separately (add
  a constraint `NOT VALID`, then `VALIDATE` it) also runs step by step when
  its deferred entry in `apps/core-copy/src/schema-rollout.ts` sets
  `commitPerChunk`.
- The runner refuses other shapes, such as several transactions in one file,
  `CONCURRENTLY` inside a `BEGIN` block, or `VACUUM`.

Never edit an applied migration: the runner refuses to run when a recorded
digest no longer matches its file. Rows recorded before digests existed have
no digest and are reported as `unverifiedHistorical`. The tool-metadata publication fence
reads that ledger through `readMigrationPublicationRevision` in
`src/queries/migration-inspection.ts`, which returns the D1
`tedix_drizzle_migrations` head on D1 and the `core_copy_migrations` head on
Postgres as the same `{id, name}` revision. The two ledgers never share a
revision, so the D1 migration command publishes only when the production API
serves from D1 (`scripts/mcp/publish-migrated-tool-metadata.ts`).

`pgTableDdl()` preserves the constraints declared by a pg-core table: partial
and expression indexes, foreign key actions, checks and unique constraints.
It does not translate the unported SQLite expressions in `review.json`.
The parity fixture applies the entire generated Postgres migration before
seeding parents, so foreign keys remain enabled.

Postgres tests run against a real PostgreSQL 17 server. The `packages/db`
Vitest global setup starts a disposable one in Docker on a loopback port,
builds one template database with every `drizzle-pg/` migration, and removes
the server when the run ends. `createMigratedStore("postgres")` copies that
template into a database of its own for each fixture, so parallel files and
parallel suites never share rows; its `engine` runs raw SQL on the same
session as `db`. Docker (Docker Desktop, OrbStack or Colima, running) is the
only prerequisite. To use a server you already run, set `TEST_POSTGRES_URL`
to its loopback URL; the setup then starts nothing.

The real-wire batch checks (`src/core-store/batch-wire.test.ts` and
`src/queries/os-workspaces/batch-wire.test.ts`) use the same server and
create and remove their own schema. A TCP proxy decodes frontend Sync and
backend ReadyForQuery messages to prove one protocol exchange for each
batch, alongside ordered results, rollback and skipped later writes.
`apps/core-copy/src/schema-install.test.ts` installs the bundled schema into
an empty database and upgrades a populated one from an older release through
the production `applySchema` path. `createPGliteFacade()` remains for
in-memory checks of hand-built DDL; it is not wire evidence.

#### Porting a SQLite trigger

Inventory the trigger's insert, update and delete effects, including changes
of organization, conflict handling and rollback. Port row effects to a
Postgres `RETURNS trigger` function using `NEW` and `OLD`, and attach it with
`FOR EACH ROW`. A `BEFORE` trigger must return `NEW` (or `OLD` for delete);
an `AFTER` trigger can return `NULL`. Use `IS DISTINCT FROM` for nullable
comparisons. Qualify the existing row on the right side of `ON CONFLICT`.
Install triggers and backfill their derived state in one migration transaction
while blocking writes to the source table. Keep the function and trigger in
that domain's migration; Drizzle schema generation does not create triggers.

[The Work Item count example](examples/pg-work-item-counts.sql) ports all three
`WORK_ITEM_ORG_COUNT_TRIGGERS` from `src/schema/work-items.ts` into one `AFTER`
function. It increments on insert, decrements on delete, and transfers counts
on an organization change. The focused DDL test executes this file and checks
backfill, unchanged-owner updates, moves, deletes and transaction rollback.
It is a worked example, not an automatically installed core migration.

An alternative is to express the derived write in the same `db.batch()` as
its source write. Use a conditional statement or a data-modifying CTE so a
failed CAS or no-op source write cannot update the derived row. Every writer,
including imports and cascades, must then use that path; otherwise retain a
trigger. A separate awaited write does not preserve atomicity.

Each lane owns its query files, schema constraints, triggers and complete
batches. Changes to shared clients, dialect helpers, generation or the batch
adapter require a lane 0 follow-up. The examples are
`work-items/project-access.ts` (set lookup), `card-style-rules.ts` (JSON filters),
and `agent-review-triage.ts` (dependent batch writes and bounded reads).
`src/core-store/parity.test.ts` exercises them through the existing D1 facade
and the in-memory PGlite facade. Existing D1 tests remain unchanged.

### Creating a Client

```typescript
import { createDbClient } from "@tedix/db/client";

export default {
	async fetch(request, env) {
		const db = createDbClient(env.DB);
		// Use db...
	},
};
```

Small Workers that only call Core API query leaves use the relation-free
factory so importing a narrow query does not initialize the full Relations v2
graph:

```typescript
import { createDbQueryClient } from "@tedix/db/query-client";
import { getRuntimeDocsSiteBySlug } from "@tedix/db/queries/docs-sites/sites";

const db = createDbQueryClient(env.DB);
const site = await getRuntimeDocsSiteBySlug(db, "handbook");
```

Applications use these package factories; they do not call `drizzle()`
directly.

### Querying Data

```typescript
import { getAppById } from "@tedix/db/queries/app-records";

// The application authorizes appId before calling query helpers.
const app = await getAppById(db, appId);
```

### Inserting Data

The caller derives and authorizes `authorizedOrganizationId` before creating
an app.

```typescript
import { createApp } from "@tedix/db/queries/app-records";

await createApp(db, {
	organizationId: authorizedOrganizationId,
	name: "Example App",
	slug: "example-app",
	primaryDomain: "example.com",
	discoveryStatus: "pending",
	metadata: {
		capabilities: {
			vertical: "ecommerce",
			checkout: { enabled: true, methods: ["redirect"] },
			cart: { enabled: true, persistCart: true },
		},
	},
});
```

### Memory ownership

`queryOwnedMemory` routes an explicit `MemoryOwnerScope`: `organization`,
`workspace` or `personal`. The authenticated caller supplies the organization,
principal and authorized workspace IDs separately from request input.
Organization memory does not require project workspace membership. Workspace
memory requires access to its workspace; personal memory requires the exact
owner principal in the same organization. Operation permissions and per-fact
visibility and use-policy checks remain the caller's responsibility.

Each owner has a separate named object with an immutable
`memory_store_identity`. Its organization guards cover facts, entities,
citations, expertise and projection state. A workspace object cannot acquire
a memory-owner identity, and a memory-only object cannot become a workspace.
Changing ownership requires a separately reviewed conversion; this interface
does not perform conversions or reinterpret existing records.

Shared D1 supports organization ownership only. Workspace and personal
requests fail rather than falling back to organization data. The owner
contract does not change `tediId`, `visibility`, `memoryScope` or `usePolicy`.
The API memory browser uses the authenticated owner read boundary; other
gateway operations, migration routing and live parity remain integration
work. Remote imports remain blocked until the recovery
and authorization prerequisites in the migration runbook are proven.

Tedi memory documents (`tedi_memory_documents`) can move to the organization
owner object. The shared `tedi_memory_store_routes` row decides where they are
served: no row or `shared`, `importing`, `owner`, `restoring`. Every shared
write checks that row in the same batch and is undone once the organization
has moved. The owner object keeps its own `tedi_memory_owner_state` and serves
reads and writes only as `owner`, reads only as `released`.
`queries/tedi-memory-move/mutations.ts` imports, aborts and restores one organization:
it fences the route, copies every row as stored, and switches only when the
parity report matches row counts, per-row hashes and the ordered read results
for each tedi, and confirms another tedi and organization are refused. A
failed report leaves the route fenced for a rerun or an abort. Each move takes
the route with a new claim (the route's `updated_at`), which the owner object
records too. A later move's claim stops an earlier one: the owner refuses its
state changes and copies, and the shared store refuses its restore writes. On
Postgres, shared writes hold a per-organization advisory lock in shared mode
and route changes hold it alone, so a route change waits for writes already
in flight. Restoring keeps
the owner rows, read-only, and reports rows of tedis since deleted from the
shared store. The internal binding exposes only the abort and the restore; no
deployed path starts an import.

## Development

`test:run` and `db:migrate:check` require Python 3 on a POSIX host. They
hold an OS file lock at `~/.tedix/locks/db-check.lock` so separate checkouts
using the same home directory queue before starting expensive DB checks.
Do not delete the lock file to release it: the kernel releases the lock when
its holders exit. Admission logs include queue time, load, wall time and child
CPU time.
Locally the chain check restores the newest digest-verified workerd snapshot
of applied migrations and replays only the pending remainder, publishing the
extended snapshot after the ledger and foreign-key inspection pass. CI
replays the entire fresh chain unless the run sets
`TEDIX_D1_CHAIN_CACHE_DIR` to a persisted snapshot cache, and
`TEDIX_D1_CHAIN_FULL_REPLAY=1` always forces the clean run.

### Generated sequence tests

`bun run --cwd packages/db test:run` includes `collaboration.property.test.ts`
and `os-shares.property.test.ts`; `test:ci` runs the same tests. Both use
fast-check with seed `20261113`, 100 sequences per property, and at most 30
operations per generated sequence. Explicit examples keep important orderings
covered alongside the generated cases.

The approval/write model checks preview edits, approval, rejection, stale
requests, merge replay, and competing human writes against real D1 queries.
The sharing model checks workspace and file links: grants, monotonic role
ceilings, revocation, disable/undo, and stale session redemption. Undo turns a
disabled link back on; it cannot undo permanent revocation or revive sessions.
These bounded models do not simulate concurrent database connections or
provider calls.

Failures include the seed, shrunk sequence, and replay path. To replay, keep
the printed seed and temporarily add `path: "<printed path>"` to that test's
`fc.assert` options, then run `test:run` with its filename. Keep the fixed seed
and shrinking enabled in committed tests.

### Versioned D1 migrations

Schema changes use Drizzle generation and Wrangler's D1 migration ledger. The
repository keeps every `migration.sql` and its `snapshot.json` under
`drizzle/<timestamp>_<slug>/`; Wrangler's `migrations_pattern` reads that layout
directly. Commit both files. The snapshots are Drizzle Kit's state ledger, not
an artifact: each carries an `id` and `prevIds`, and `drizzle-kit check`
(`db:migrate:collision-check`) validates the whole set on every run and walks
the chain to find branch points, merging commutative branches and reporting a
conflicting fork with its fork point. A missing snapshot makes the next
generated migration record the wrong parent and silently disables that
detection, so the full chain stays committed even though only the newest
snapshot feeds `generate`. The recorded decision is to accept the checkout
weight — the set is a few hundred megabytes in the working tree (about 340 MB
in October 2026), though it packs to about 0.5 MB per snapshot in git because
near-identical JSON deltas well. A worktree that never runs `db:migrate:*` may
instead exclude `packages/db/drizzle` with `git sparse-checkout`.
`.gitattributes` marks the snapshots generated so they stay out of diffs and
reviews.

A few intermediate snapshots are labeled reconstructions of SQL-replay states
rather than original generated files. Their IDs link the neighbouring
snapshots; the corresponding SQL and integrity hashes are unchanged.

Run these commands from `packages/db`:

```bash
# Generate an unrecorded draft, then review SQL and snapshot
bun run db:migrate:generate -- --name add_attempt_count
# Complete authorized review/annotations before the first immutable hash
bun scripts/migration-integrity.ts --write
bun run db:schema:check
bun run db:migrate:check

# Custom generation follows the same review-before-record workflow
bun run db:migrate:generate -- --custom --name custom_change
bun scripts/migration-integrity.ts --write

# Inspect the configured production database (read-only)
bun run db:migrate:list

# Compare the declared schema to live D1 without applying changes
bun run db:drift:check

# Open Drizzle Studio for visual database management
bun run db:studio
```

### Recovering overwritten tool classes

The immutable `20261114160256_require-tool-class` migration overwrote valid
tiers when their policy lacked `declared: true`. The migration runner refuses
to apply that migration to populated tool tables. Existing installations need
an operator-managed preservation and recovery plan before upgrading.

If the migration already ran, preserve the pre-migration backup and leave the
live database in place. The `20261114213503_recover-derived-tool-classes`
forward migration restores the former transport/capability baseline only for
unchanged synchronized rows with matching annotations and source provenance.
The migration removes the backfill's `declared` flag so inferred classes still
go through critical-action checks.
Curated policy fields, known Notion exceptions, later edits, missing provenance
and conflicting pre-migration audit samples are excluded for review. This is
rule-based recovery, not proof of every historical value; source provenance
cannot reconstruct a manual class or a previously empty capability. Preserve
a before/after change log and list excluded rows in the incident evidence.

Own-account activation follows the
[installation manifest lifecycle](../../docs/public/installation-manifests.md#backup-restore-and-upgrade).
See the [database operating rules](AGENTS.md#validation) for migration review
and immutability requirements.
Generation validates recorded history without adopting drafts, including when
Drizzle reports `no_changes`. The explicit integrity `--write` command runs the
existing SQL safety checks and requires every snapshot before recording hashes.
Missing or corrupt recorded history refuses generation. Once recorded, SQL is
immutable; subsequent corrections require another migration.
`db:migrate:check` rejects inconsistent Drizzle history, changed applied SQL,
stale snapshots, unreviewed destructive DDL, and any migration chain that fails
on an isolated D1 or violates integrity/foreign keys.
The schema snapshot check passes only when pinned Drizzle Kit RC5 returns the
machine-readable `no_changes` status; an exit-zero `ok` response means the
dry-run found SQL changes and fails the gate. Drizzle commands run through the
package-installed binary, never a download-on-demand `bunx` fallback.
A destructive migration requires maintainer review plus a data-preservation
and rollback plan; review is not a safety waiver.
The managed release procedure captures a Time Travel bookmark before writes and
targets the production database with the production environment's D1-scoped
credential, runs `PRAGMA optimize` after changes, and requires the exact live
ledger with no unreviewed schema drift. See the
[live drift checker](scripts/check-live-drift.ts)
for the accepted schema differences and verdicts.

## Environment Variables

Required for live D1 inspection, Studio, and authorized migration operations.
Generation and schema checks run locally without credentials. The live scripts
(`db:migrate`, `db:migrate:list`, `db:drift:check`, `db:studio`) read these
from the shell environment; export them (or prefix the command) before running:

```bash
CLOUDFLARE_ACCOUNT_ID=your-account-id      # Wrangler-backed scripts
CLOUDFLARE_API_TOKEN=your-d1-scoped-token  # Wrangler-backed scripts
CLOUDFLARE_D1_DATABASE_ID=your-database-id # db:studio (drizzle-kit d1-http)
CLOUDFLARE_D1_API_TOKEN=your-api-token     # db:studio; also accepted as the
                                           # token for the Wrangler scripts
```

Use the `d1_databases[0].database_id` from this package's `wrangler.jsonc` and
a token scoped to D1 on that account. Nothing here reads a secret manager;
supply the values from whichever store your installation uses.

## Architecture

This package owns the Cloudflare D1 (SQLite) data plane. It provides:

- **Type-safe schema** using Drizzle ORM with `snake_case` column naming
- **JSON fields** for flexible metadata (app capabilities, product attributes)
- **Optimized queries** with proper indexing
- **Geographic utilities** for location-based features
- **d1-http driver** for remote schema management via Cloudflare API

### Package Exports

```typescript
import { createDbClient } from "@tedix/db/client"; // Database client factory
import { createDbQueryClient } from "@tedix/db/query-client"; // Relation-free factory
import { apps } from "@tedix/db/schema/apps"; // Direct schema leaf
import { getAppById } from "@tedix/db/queries/app-records"; // Query functions
import { startWorkItemAttempt } from "@tedix/db/queries/work-items/attempts"; // Split domain leaf
import type { App, NewApp } from "@tedix/db/schema/apps"; // Inferred types

// For Zod validation schemas, import from api-contract (direct paths, no barrel):
import { AppCapabilitiesSchema } from "@tedix/api-contract/schemas/app-capabilities"; // Zod validation
```

### Directory Structure

```
packages/db/src/
├── client.ts              # Drizzle D1 and session client factories
├── schema/                # Drizzle table definitions
│   ├── index.ts           # Whole-schema manifest for initialization
│   ├── relations.ts       # Relations v2 composition
│   ├── relations/         # Cohesive defineRelationsPart() modules
│   ├── apps.ts            # App entity
│   └── <domain>.ts        # Tables, indexes, inferred row types
├── queries/
│   ├── app-records.ts     # App CRUD: one direct leaf
│   ├── apps.ts            # Hostname and App Store lookups
│   ├── catalog/           # Split domain, no index.ts or facade
│   │   ├── get-app.ts
│   │   └── mcp-tools.ts
│   └── work-items/
│       ├── resources.ts   # Resource pools
│       └── scheduler.ts   # Ranked scheduling
├── test/                  # D1 facade and schema-derived fixtures
└── utils/                 # Batch, projection, JSON, and result helpers
```

### Query Function Patterns

Database query functions are stateless and take the narrowest canonical client
first: `DbClient` for Relations v2 leaves or `DbQueryClient` for Core API-only
leaves. Required input objects use a `Params` suffix; optional pagination,
ordering, or feature switches use `Options`. Only `build*Statement()` returns
an unexecuted statement for batch composition.

Use verb-first names: `get` for one row, `list` for a deterministic collection,
`find` for criteria, and explicit mutation verbs such as `create`, `update`,
`claim`, `reserve`, or `settle`. Computed return objects use a `Result` suffix.

### Type System

**Single Source of Truth Hierarchy:**

1. Drizzle schemas define physical rows and inserts.
2. Persistence types are inferred with `$inferSelect` and `$inferInsert`; table
   shapes are never copied by hand.
3. Query projections and computed results are named beside their query owner.
4. API schemas and transport types live in `@tedix/api-contract`; applications
   normalize persistence results at their boundary.
5. DB-shaped validators use `drizzle-orm/zod`, while API validation remains in
   `@tedix/api-contract`.

### JSON Field Handling

JSON columns declared with `text(..., { mode: "json" }).$type<T>()` are decoded
by Drizzle. Keep their type aligned with the API contract; do not parse them in
routers.

```typescript
const metadata = app.metadata; // typed and decoded from the schema definition
```

### Tenant scope

Applications authorize tenant-owned data access before calling query helpers.
Use an organization-scoped query when the operation requires that predicate,
such as `getAppByIdForOrganization`; an ID-only helper such as `getAppById`
does not authorize access on its own. Global catalog/configuration rows and
immutable ledgers have their own documented ownership rules; do not add a fake
`organizationId` merely for uniformity.

Output revisions, run artifacts/events and memory queries take `TenantScope`
from `@tedix/db/tenant-scope`: `{ organizationId, workspaceId? }`. Pass the
workspace when known, and keep the same scope through nested queries and log
store reads. Organization-wide jobs omit it. Inputs that already carry the
organization also carry the scope; ID-only queries take it after the client.

`normalizeTenantScope` validates the routing identity at the query boundary.
Organization IDs stay opaque: a query maps `organizationId` to its schema's
`orgId` or `organizationId` property without renaming physical columns. This
contract does not select a different store yet. Rows without an organization
column, such as skill-run artifacts, still depend on the caller authorizing
the parent run. A supplied scope does not replace that authorization.

```typescript
export const yourTable = sqliteTable("your_table", {
	id: text("id").primaryKey(),
	organizationId: text("organization_id")
		.notNull()
		.references(() => organizations.id, { onDelete: "cascade" }),
	// ...
});
```

> **See also:** the public
> [Cloudflare architecture](../../docs/public/cloudflare-architecture.md) for
> the D1 control-plane boundary.

## Integration

### Who Can Import from `@tedix/db`

| Consumer              | Access                                       | Notes                                                                                                                                |
| --------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/api`            | **Client + direct query modules**            | Primary API; routers/services do not own Drizzle builders                                                                            |
| `apps/docs`           | **Relation-free client + Docs query leaves** | Build/control plane maps persistence rows and orchestrates R2                                                                        |
| `apps/docs-runtime`   | **Relation-free client + site lookup leaf**  | Public edge resolves the active immutable build before serving R2                                                                    |
| `apps/tedi-runtime`   | **Narrow runtime D1 query leaf**             | `queries/tedi-runtime-bootstrap` keeps Drizzle out of the Agent Worker, including email dispatch                                     |
| `apps/mcp`            | **Narrow carve-out**                         | Reviewed tenant matching, MCP task ledger/workflow, and inline payment/receipt/audit enforcement; general app/tool reads use the API |
| Other allowed Workers | **Checked paths only**                       | See the import restrictions and storage-owner manifest linked above                                                                  |

### Who Should NOT Import from `@tedix/db`

These apps should use `@tedix/api-contract` for types and oRPC for data:

- `apps/os`
- `apps/mcp-ui`

### Import Examples

```typescript
// CORRECT: apps/api — primary consumer
import { createDbClient } from "@tedix/db/client";
import { getAppById, listApps } from "@tedix/db/queries/app-records";

// CORRECT: docs-runtime — narrow Core API client and serving projection
import { createDbQueryClient } from "@tedix/db/query-client";
import { getRuntimeDocsSiteBySlug } from "@tedix/db/queries/docs-sites/sites";

// CORRECT: OS/widget — use api-contract (direct paths, no barrel)
import { AppSchema } from "@tedix/api-contract/schemas/app";
import { VerticalSchema } from "@tedix/api-contract/schemas/app-capabilities";

// WRONG: OS/widget should NOT import from @tedix/db
import { apps } from "@tedix/db/schema"; // Use oRPC client instead
```

**App data flow:**

- `apps/api` - Uses direct `@tedix/db/queries/<domain>` modules for database access
- `apps/docs` - Uses direct Docs query leaves and maps DB rows to its application contracts
- `apps/docs-runtime` - Uses the narrow site lookup leaf before serving immutable R2 content
- `apps/os` - Uses `@tedix/api-contract` types via oRPC
- `apps/mcp` - Uses `@tedix/api-contract` + API service binding for app/tool data; DB access is limited to reviewed tenant matching, task ledger/workflow, and payment/receipt/audit enforcement
- `apps/mcp-ui` - Uses `@tedix/api-contract` types via oRPC

## License

AGPL-3.0-only. See the [repository license](../../LICENSE).

### App Tools + CSP

Configuration-driven MCP + widget settings live in D1:

- `app_tools` — Tool definitions, schemas, and widget routing (`widgetKey`)
- `app_tool_csp_domains` — Per-tool CSP allowlist (app-level CSP is in `mcpConfig.widgetCSP`)
