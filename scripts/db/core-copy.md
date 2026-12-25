# Paced core copy

`core-copy.ts` supplies `copyPages`, `keysetSource`, `archiveSource`,
`saveCheckpoint`, `loadCheckpoint`, and `verifyCopy`. It has no production
connection, credentials, environment lookup, or automatic database discovery.
Readers, the Postgres query callback, and archive transport are injected.
Rehearse with a local SQLite capture, PGlite, and archive fixtures:

```sh
bun run --cwd packages/db test:run src/copy/core-copy.test.ts
bun run --cwd packages/db type-check
bun run type-check:scripts
```

## Ship release locks

To check whether core-copy can grant release locks, first send `POST /ship-lock/inspect`
with `{"surface":"production-migration"}`. All routes use the existing core-copy
admin bearer token (or `x-tedix-core-copy-token`). Send JSON objects with exactly
the fields below and no query parameters. Keep tokens and holder values out of logs.

| POST path               | JSON body                                     | HTTP 200 response                                                                                                                          |
| ----------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `/ship-lock/inspect`    | `{"surface":"production-migration"}`          | `{"active":false,"ever_granted":false,"holder":null}` on a fresh install; otherwise current flags and that surface's full holder or `null` |
| `/ship-lock/acquire`    | `{"holder":T}` or `{"holder":T,"previous":P}` | `{"ok":true}`                                                                                                                              |
| `/ship-lock/assert`     | `{"holder":T}`                                | `{"ok":true}`                                                                                                                              |
| `/ship-lock/release`    | `{"holder":T}`                                | `{"ok":true}`                                                                                                                              |
| `/ship-lock/activate`   | `{"confirm":"d1-fence-verified"}`             | `{"active":true}`                                                                                                                          |
| `/ship-lock/deactivate` | `{"confirm":"before-first-grant"}`            | `{"active":false}`                                                                                                                         |

`T` and `P` stand for complete objects, for example:

```json
{
	"surface": "production-migration",
	"owner_token": "unique-per-acquisition",
	"target_sha": "0123456789abcdef0123456789abcdef01234567",
	"started_at": 1798000000,
	"github_run_id": "123",
	"github_job_id": "456"
}
```

Surface: 1–128 lowercase letters, digits or hyphens, starting with a letter.
Owner: a fresh unique token, 1–128 ASCII letters, digits, underscores or hyphens.
Use a full lowercase commit SHA and a positive safe JSON integer for Unix seconds.
GitHub IDs are both positive decimal strings (up to 20 digits, no leading zero)
or both `null` for a hand deploy. Age never releases a holder.

A normal acquire requires an empty surface; retrying the exact current tuple succeeds.
For takeover, private ops must verify the exact incumbent GitHub run and job and
its `completed` status first. A queued or waiting job is not complete. Pass the
inspected tuple as `previous`, with the same surface and a new owner. A mismatch,
including an empty surface, refuses replacement. A hand deploy cannot be taken
over this way. Assert and release require the entire current tuple.

Only HTTP 200 confirms the requested operation. Malformed input returns 400;
missing/incorrect authorization returns 401, and unavailable service or admin
configuration returns 503. Disabled grants, conflicts and lost ownership return 409. On a lost reply, inspect before proceeding: retry acquire with the same tuple,
and never release a different holder. A transport error is not permission to deploy.
All operations use one statement on writable Postgres, independent of Worker lifetime.

**Deployment receipt:** LEAD deploys the normal migration and core-copy under the
existing release locks. Match `GET /healthz`'s `deployedSha` to the release,
then inspect for `active:false`, `ever_granted:false`, `holder:null`. No acquire
probe or activation is needed. Save both receipts without credentials.

**Separate private ops switch:** with releases paused and all callers drained,
confirm D1 is empty, fence D1 inserts, then read it a second time and confirm it
is still empty. Only the separately authorized operator may then send
`POST /ship-lock/activate` with `{"confirm":"d1-fence-verified"}`. The Worker cannot
see D1: that value is the operator's statement that the fence is in place and D1 is
empty. Require HTTP 200 and verify by inspect. Switch all callers together;
never fall back to D1.

Before the first grant, rollback is `POST /ship-lock/deactivate` with
`{"confirm":"before-first-grant"}`. Only an inspect showing `active:false` afterwards
permits restoring D1 callers and removing the fence while paused. A first grant
sets `ever_granted` in the same update; even releasing the last lock cannot
clear it, so rollback is then refused for good. If rollback is refused or its
outcome is unknown, keep D1 fenced.

Each switch is one guarded update that needs the opposite `active` value,
`ever_granted:false` and no holders. Otherwise it changes nothing and returns 409
with the current flags, for example
`{"error":"switch_refused","active":true,"ever_granted":false}`. A missing or wrong
confirmation, or any extra field, returns 400 before any SQL runs, so sending `{}`
shows that a route is deployed without switching anything.

After any response other than 200, including a lost one, inspect before doing
anything else. The update may have committed: `active:true` with
`ever_granted:false` means activation succeeded. Never answer an unclear
activate with a blind retry or a deactivate.

Both routes are temporary. Remove them once the switch is confirmed.

## Restore-uniques migration receipt

An authorized release operator can fetch
`GET /schema/receipts/restore-task-and-catalog-uniques` from
core-copy. It returns the migration name, its reviewed SQL SHA-256, and the
outcome and timestamp recorded in the ledger. A successful `POST /schema` that
applies this migration also returns a `receipt` with the aggregate counts
reported by Postgres. `applyCounts: null` means the export has no counts for
that application. Preserve any original apply receipt and leave absent counts
unknown.

Post the scoped receipt and the original apply response's build or reviewed
SQL digest on the Tedix Work and its independent Check. Reviewers read the
record through their usual Work access.

## Copy and resume

Declare each table's physical name, primary/unique key columns, and the
columns to copy. Omit generated columns. Column kinds are `value` (unchanged),
`json` (SQLite JSON text to JSONB), `boolean` (0/1 to boolean), `epoch` (epoch
seconds to timestamptz), and `timestamp` (a timestamp with an explicit UTC/offset
to timestamptz). Use `value` for text timestamp columns. The destination schema,
constraints, and triggers must already exist; this tool does not create them.

A target `GENERATED ALWAYS AS IDENTITY` column can preserve source rowid
order. Include the column in `columns` (normally `value`) and set
`sourceRowid` to its name; it must not be a copy key. `keysetSource` exposes
`__copy_rowid` and `archiveSource` exposes `__rowid`; both are normalized into
the declared column. Page writes use `OVERRIDING SYSTEM VALUE`, and the copy
advances the identity sequence to the source high water before paging, or to
each page maximum when the source has no high water. Resume checksums include
the preserved ordinal, so a changed target `release_order` fails verification.

For example, from a local harness with an open SQLite `sqlite` and PGlite `pg`:

```ts
import {
	copyPages,
	keysetSource,
	loadCheckpoint,
	saveCheckpoint,
	verifyCopy,
} from "./scripts/db/core-copy";
import type { CopyTable } from "./scripts/db/core-copy-types";

const table: CopyTable = {
	table: "example_records",
	keys: ["id"],
	columns: { id: "value", metadata: "json", updated_at: "timestamp" },
};
const source = keysetSource({
	id: "local-capture-v1",
	table: table.table,
	highWater: 1200,
	read: async (sql, params) => sqlite.prepare(sql).all(...params),
});
const query = (sql, params) => pg.query(sql, params);
const checkpoint = "/tmp/example-copy.json";
// On resume, use: const state = await loadCheckpoint(checkpoint).
const state = undefined;
const result = await copyPages({
	table,
	source,
	query,
	state,
	pageSize: 250,
	pauseMs: 1000,
	save: (next) => saveCheckpoint(checkpoint, next),
});
await verifyCopy(table, query, result);
```

Use a separate checkpoint per table and pass, with one writer per checkpoint
and target table. The source ID identifies an immutable capture or frozen
window. Supply its rowid high water explicitly; an indexed descending rowid
lookup on the local capture can obtain it. The tool never counts or hashes D1
again. It reads sequential pages of at most 500 rows, with a configurable pause
before every source read, including after resume.

Each target page is one atomic SQL upsert using one JSON parameter, rather than
per-row statements. JSON recordsets keep bind counts constant. Composite keys
are supported. A checksum of normalized source rows is compared with the
upsert's returned rows before checkpointing. Checkpoints hold keys, page hashes,
and the source cursor; source payloads are not retained. The file helper replaces
the checkpoint atomically. Resume verifies previously saved pages on the target
before skipping them and rejects changed table, source/window, or page size.
An uncheckpointed upsert can be replayed. The plan and keys remain sensitive
operator state; keep checkpoint files outside source control.

`verifyCopy` joins each saved key set to the target in one query and compares
its hash with the saved page hash. It detects missing or changed copied rows,
without reopening D1 or R2. It does not prove there are no extra target rows.
Verify each pass before starting a delta that intentionally changes earlier
rows; earlier receipts describe the earlier pass.

For the docs registry, copy `docs_sites` without its target-only
`active_release_id` column, copy `docs_releases` with
`sourceRowid: "release_order"`, verify both passes, then call
`restoreDocsReleaseMarkers(query, siteIds)` for the copied site IDs. It rebuilds
`active_release_id` from each site's latest `(created_at, release_order)`
receipt and writes only that marker column, so the active-build trigger cannot
replace it. Do not run it before all site receipts are copied and verified.

## Hot windows and delta

For hot rows add `hot: { column: "created_at", from: cutoff }`. The cutoff uses
the column's stored representation. History outside this window comes from
archive objects, not an unbounded history scan on D1.

For updates add `delta: { column: "updated_at", after, through }`. The order is
`(updated_at, rowid)`, retaining every row when timestamps tie. The lower time
is inclusive with starting rowid zero; the upper time is inclusive. To continue
a known lower tuple, also set `afterRowid`. Preserve the source timestamp's type,
precision, and sortable representation; do not mix timestamp formats. For an
append-only table, omit `delta` and set `afterRowid` to the previous high water.
Rowid-only delta cannot detect updates to old rows or deletions.

A rowid high water is not a snapshot. Use immutable captures for rehearsal and
a separately authorized writer freeze for a final cutover pass. Delta requires
reliable, monotonic `updated_at` writes; deleted rows need a separate tombstone
or reconciliation procedure. This tool does not activate a cutover. Before any
separately authorized remote reader is supplied, review `EXPLAIN QUERY PLAN`
and its rows-scanned budget for the exact window and index. A small LIMIT alone
does not bound scanned rows. This lane opens no remote D1 connection.

## EU history

`archiveSource` accepts only an HTTPS EU R2 jurisdiction endpoint. Supply
`nextKey(prefix, after)` (one lexically next key, or null) and `get(key)`
(compressed bytes). Both can use local fixture objects. The prefix is
`d1-archive/v1/<table>/<encoded-organization>/`. Use a read-only transport;
the module never writes or deletes archive objects.

Archive chunks retain `__rowid`; only the declared columns enter Postgres.
Resume records both object key and row offset, or marks a finished object so
it can list forward without reading it again. Gzip expansion is bounded to
16 MiB per object. When the key contains the retention SHA-256 suffix, the
compressed bytes must match it. Objects and listing must remain immutable for
the pass. No day-prefix pruning is applied: a chunk can span multiple days.
Organization fields are checked when present; indirect ownership uses the
archive's organization prefix, as recorded by retention.

Import history into its declared history destination, with a key that retains
any distinct versions needed by that table. Overlapping chunks with conflicting
versions of the same key cannot satisfy both page receipts; verification fails
rather than proving a lossy import. Do not mix history and hot/core writers
against the same keys during verification.
