---
title: "D1 log storage"
description: "D1 log storage"
---

# D1 log storage

The main database holds business state and authority. The append-only log
classes get their own capacity: a second D1 (`LOGS_DB`) for the rows, R2 for
large bodies and for a permanent copy of every row that leaves the main
database. A second D1 is preferable to Analytics Engine for these rows: the
app needs exact event bodies, identifiers, tenant filters and ordered
timelines, not sampled aggregates.

The `LOGS_DB` binding enables merged reads. Without it, readers use the
main database. MCP attribution receipts are always written to the main
database; only the retention job moves eligible ones to `LOGS_DB`.

## Where each class goes

| Class                                           | New rows                                                                                              | Rows past the keep window                                         |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Known MCP execution telemetry                   | `mcp.telemetry` console line → Workers Logpush `workers_trace_events` → R2; metadata over 4 KiB in R2 | Historical rows age out of `LOGS_DB`                              |
| Every other audit action                        | Main D1, including rows composed into a main-database batch                                           | `move_to_logs_db`                                                 |
| `tedi_runtime_events`                           | Main D1                                                                                               | `move_to_logs_db`                                                 |
| `kernel_runtime_events`                         | Main D1                                                                                               | `move_to_logs_db`                                                 |
| `kernel_request_events`                         | Main D1 (inserted from its request row in one batch)                                                  | `move_to_logs_db`, 30-day floor; `listKernelRequestEvents` merges |
| `platform_cron_executions`                      | Main D1                                                                                               | `move_to_logs_db`, 90-day floor; finished runs only               |
| `tedi_usage_events`, `widget_events`            | Main D1                                                                                               | `move_to_logs_db`, 30-day floor (formerly deleted at 30 days)     |
| `workflow_run_ledger`                           | Main D1                                                                                               | `move_to_logs_db`, 90-day floor; finished runs only               |
| `skill_run_artifacts`                           | Pointer row in main D1; body in the private artifact bucket when over 4 KiB                           | `move_to_logs_db`                                                 |
| `external_agent_attributions`                   | Main database                                                                                         | `move_to_logs_db`, 7-day floor; eligible MCP receipts only        |
| Workflow source snapshots                       | Main D1 `skill_workflow_sources`, one row per skill and SHA-256                                       | n/a                                                               |
| `tedi_call_costs`                               | Core, with verified copies at settlement for the organization pilot                                   | `copy_to_logs_db`, 90-day floor for eligible platform receipts    |
| Other financial ledgers, security audit, grants | Main D1                                                                                               | Not moved by these policies                                       |

The execution telemetry allowlist covers `mcp.tool.execute`, `mcp.tool.error`,
`mcp.code.execute`, `mcp.code.error`, `mcp.prompt.execute`, `mcp.prompt.error`,
`mcp.resource.read` and `mcp.resource.error`. With the Logpush archive live,
`audit.createTelemetryBatch` and `audit.createEvent` emit each of these actions
as one bounded `mcp.telemetry` console line — hashed actor, allowlisted
metadata, R2 spill pointer — instead of an audit-store write. Access denials,
payment events, unknown actions and audit inserts composed into main-database
batches stay in main D1. New telemetry actions require an explicit review
before redirecting.

With the private EU R2 binding `MCP_TELEMETRY_ARCHIVE`, API audit search and
analytics trace and execution lookups merge the latest 15 minutes of delivered
telemetry from `workers-trace/YYYYMMDD/` with historical database results.
The archive uses the authenticated organization and keeps actor IDs hashed.
Reads limit how many objects and bytes they scan. If the archive is unavailable
or exceeds those limits, the database reads still run and the API logs the
archive failure.

Why runtime and kernel event rows are not redirected at write time: twenty
query modules read them with joins and correlated checks that need the row in
the same database as its parents. Examples: the Home finished-run feed joins
`kernel_runtime_runs` with `tedi_runtime_events`; cause-bound kernel events
are `INSERT ... SELECT` from their cause row; artifact contribution receipts
join the producer event by id and payload; interaction review checks the
`tool.completed` evidence row; conversation purge deletes by conversation.
Keeping new rows in the main database for the keep window keeps every one of
those correct. The retention move bounds what the main database holds to the
keep window, and the merged readers keep older rows visible.

## Work events: retain in main

Decision, 26 Nov 2026: close the proposed `work_events` move without enabling
it. The terminal-for-90-days proposal is a risk-analysed plan, not an obsolete
one. Calling this table minor core growth is an unmeasured judgment: row
counts and daily row rates establish neither storage cost nor reclaimable
bytes. No eligible-row or byte measurement supports that claim here.

The proposed exclusions (attempt grants, creation, personal-agent and
authorization events) protect important dependencies, but do not establish a
complete safe subset:

- `work-items/attempt-limit.ts` counts historical `lane.attempt_granted`
  receipts. `work-items/specification-access.ts` derives creator authority
  from `work.created`, and `mcp-governance.ts` joins authorization receipts
  and revocations in the same database. These rows must remain in main.
- `work-items/lane-attempt-grants.ts`, `work-items/shared-run-limit.ts`,
  `work-items/lane-failure-decisions.ts`,
  `work-items/lane-verdict-hold-grants.ts`, `work-items/lane-state.ts`,
  `work-items/lane-stop-notices.ts`,
  `support.ts` and `personal-agent-outbound.ts` use event existence to guard
  actions. Moving a guard receipt can make an old action eligible again or
  hide an existing grant. The stopped-lane notifier also has a whole-ledger
  pass for later agent reactivation or reopened Work; terminal age alone is
  insufficient.
- Event rows can change after insertion, including personal-agent delivery
  state and project/objective scope maintained by database triggers. A move
  must account for later mutations as well as compare copied contents before
  deletion.
- `listWorkItemEvents`, `listWorkActivity`, `readWorkWaitPage` and the state
  change/head queries in `work-items/events.ts` still need a shared ordered
  history. A future move must preserve original ids and sequences, deduplicate
  overlap before limiting, and retain visibility across every logs partition.

Reconsider implementation with a measured eligible subset and its bytes,
including index cost and destination headroom, plus a complete reader and
mutation audit. Prove old authority and duplicate guards remain effective,
and exercise history cursors across a copy/delete boundary before activation.
Until then, `work_events` has no logs move policy. This closes the proposed
implementation on correctness and evidence grounds; it does not establish
that the table is small or that a future safe move has no value.

## Settled Work Attempt steps pilot

The pilot copies steps for one explicitly selected, settled Attempt at a time.
Core continues to own the Attempt, its messages, and every new step. There is
no scheduled retention policy for this class.

1. Confirm the Wave 2P receipts and current writer headroom. The Database
   owner identifies the pilot organization, Work Item, settled Attempt, and
   active writer. Capture the recovery point and application build.
2. Apply logs migration `0024_work_attempt_steps.sql` through the authorized
   migration path on the writer and every numbered logs binding used by the
   API. Verify the table, organization purge fences, and indexed query plans
   on production D1 before deploying the merged readers. Keep any partition
   holding copied steps bound for reads, including after rotation.
3. Call the internal oRPC procedure `workItems.copySettledAttemptSteps`
   (`POST /rpc/workItems/copySettledAttemptSteps`, using the oRPC serializer)
   with a platform-admin credential scoped to the selected organization.
   Pass the Work Item and Attempt IDs as `id` and `attemptId`. The Worker uses
   the authenticated organization and its current `LOGS_DB` writer; neither is
   selectable in the body. Start with no `afterSeq`. Save the `verifiedRows`
   and `nextAfterSeq` receipt, then replay the same input and compare the
   receipt. Advance only to a successful `nextAfterSeq`, and stop at null.
   Stop on a mismatch or writer rotation and retain the original core history.
4. Record the migration and deployed build separately from the pilot. Compare
   the tenant-scoped history before copying, after copying, and after replaying
   a page. Check step IDs and contents, earliest and latest sequence, and
   incremental, snapshot and cursor reset responses. Exercise one active
   append and a read from another organization. Record the receipts on the
   Work Item without publishing step text.
5. Any source retirement requires a separate Database-owner authorization,
   demonstrated read parity, and a tested restore. The pilot has no source
   deletion path. Before approving retirement, verify that the restore
   reproduces original IDs, sequences and history after a partition outage.

## Completed agent-session timeline pilot

The pilot copies timeline fields and original insertion sequences for
processed events from one explicitly selected ended session. The exact
organization, user, harness and session key must match the core session
report. A turn reported as `done` can still continue. Both the event time
and processing time must precede the approved cutoff.

The user timeline and delegated activity read use the same tenant-scoped
page and cursor. During overlap, the core row wins by event ID. The core
ledger still supplies the insertion watermark and daily coverage. The logs
projection preserves the inline body or its private R2 reference and the
activity digest. Hydration uses the existing owner-scoped R2 reader.

The reader audit found these other dependencies on core:

- Event ingestion uses the source key for replay protection. Pending heads,
  processing leases, settlement, failed retries and manual rebuilds need the
  original rows.
- Prompt lookup for open requests, previous and recent turns, lesson
  reflection and coverage, and body retention need the original ledger.
- Session identity, membership and delegations stay on their existing
  authorization paths. Organization deletion fences and purges the copy
  on each logs partition along with the other organization-scoped logs.
- Core-to-Postgres copy and capacity inventory still read the core table.

1. Database selects the pilot organization, user, ended session, cutoff and
   active writer. Confirm Wave 2A1's independent check has passed and logs have
   headroom, capture the recovery point, and record the application build.
2. Apply `0026_agent_session_events.sql` through the guarded logs migration
   path on the writer and all bound historical logs partitions before
   deploying the timeline reader. Verify the migration ledger, query plans
   and organization purge triggers on each target.
3. A platform admin calls `workAgentSessions.copyCompletedSessionEvents`
   over direct RPC scoped to the selected organization. The procedure uses
   the Worker-bound core store and current `LOGS_DB` writer. Supply `userId`,
   `harness`, `sessionKey`, and the UTC `before` cutoff with millisecond
   precision (for example, `2026-12-01T00:00:00.000Z`). Start
   without `afterSequence`. Reuse the cutoff on retries and advance only to
   a verified `nextAfterSequence`. Stop at null or on a parity error. The
   pilot has no scheduled copy or source deletion.
4. Record migration and deployed build separately. Compare the authenticated
   timeline before copy, after copy and after replay, including equal-time
   events, page cursors, coverage, R2 payloads and a wrong-tenant read. Record
   the receipts on the Work Item without publishing private event text.
5. Before considering source retirement, obtain Database-owner approval,
   prove parity for every affected reader and replay guard, and rehearse
   restore with the original IDs, sequences and private body references.

## Completed catalog sync-log and health-history pilot

The pilot copies finished `app_catalog_sync_logs` rows (status `completed` or
`failed` with a completion time before the cutoff) and `app_catalog_health_history`
rows older than the cutoff. Running syncs never move. Core keeps the catalog
definitions, status authority and every source row. The pilot has no scheduled
copy and no source deletion path. Change, tool-test and drift readers are a
separate follow-on.

Readers:

- `getRecentAppCatalogSyncLogs` reads core and every bound partition with the
  same ordering (`started_at`, then `id`, newest first), dedupes by id with core
  first, and applies the limit after the merge.
- `calculateCatalogAppUptime` counts core rows in the window, then counts
  partition rows older than core's oldest row for that app. Core keeps a time
  suffix of each app's history, so overlapping copies are never counted twice.
- `ensureCatalogSnapshotSyncLog` returns an existing core or archived row for
  the snapshot id before inserting, so a replay after source retirement cannot
  recreate a finished run.
- The copy skips ids a historical partition already holds and verifies them
  there, so a replay after writer rotation does not duplicate rows.

Handoff, in order:

1. Database selects the cutoff and active writer. Confirm Wave 2A2's check has
   passed, logs have headroom, and capture the recovery point and build.
2. Apply `0029_catalog_history.sql` through the guarded logs migration path on
   the writer and every bound historical partition before deploying the readers.
   Verify the migration ledger and both `app_catalog_*` tables on each target.
3. A platform admin calls `catalog.copyCompletedHistory` over direct RPC with
   `table: "sync_logs"` or `"health_history"` and the UTC `before` cutoff with
   millisecond precision. Start without `after`. Reuse the cutoff on retries and
   pass back the returned `next` cursor until it is null. Stop on a conflict
   error, which means an archived row differs from core.
4. Record migration and deployed build separately. Compare
   `catalog.getSyncLogs` and an app's uptime before copy, after copy and after
   replay, and record the receipts on the Work Item.
5. Source retirement needs Database-owner authorization, read parity for both
   readers and the replay guard, and a tested restore that reproduces the
   original ids and history after a partition outage. `deleteOldHealthHistory`
   and catalog merge still act on core only.

## Event ledger pilot

The pilot copies append-only ledgers for one organization at a time. Core
keeps every source row and remains the authority. The retention engine
cannot move these tables (`logs_db_unsupported`), and no code path deletes
from core. Floors are proposals; each owning area confirms its floor before
anything is retired.

| Table                                 | Age column         | Floor | Copied rows          | Core guard that must survive a delete      |
| ------------------------------------- | ------------------ | ----: | -------------------- | ------------------------------------------ |
| `external_agent_workload_token_uses`  | `token_expires_at` |    30 | all                  | `(issuer, jti)` replay key                 |
| `machine_provider_probe_results`      | `expires_at`       |    30 | all                  | none after expiry                          |
| `provider_probe_receipts`             | `expires_at`       |    30 | all                  | none after expiry                          |
| `provider_probe_results`              | `expires_at`       |    30 | all                  | none after expiry                          |
| `provider_event_deliveries`           | `created_at`       |    30 | `sent`, `discarded`  | none; pending rows stay                    |
| `skill_usage_events`                  | `created_at`       |    90 | all                  | `(run_id, execution_epoch)` duplicate key  |
| `tedi_artifact_contribution_receipts` | `created_at`       |    90 | all                  | one receipt per `artifact_id`              |
| `tedi_cron_executions`                | `started_at`       |    90 | `success`, `failure` | `(tedi_id, fire_key)` re-fire key          |
| `tedi_email_events`                   | `created_at`       |    90 | all                  | deterministic event id; message `set null` |

Readers that must merge LOGS_DB before any source delete:
`skill-failure-signals.ts`, `catalog/maintenance.ts`,
`knowledge-market/skill-usage.ts`, `knowledge-market/inventory.ts`,
`flywheel/compounding-signals.ts`, `flywheel/pulse.ts`,
`skill-retrieval-utility.ts`, `strategy-map.ts` and `skill-draft-sweep.ts` for
usage; `artifact-policy/releases.ts` for contribution receipts;
`governance-overview.ts`, `legacy-skill-display-reports.ts`,
`flywheel/cron-darkness.ts` and `flywheel/cron-executions.ts` for cron runs.
Each guard in the table also needs a replacement that works without the core
row. The probe, workload, delivery and email tables have no history reader.

Core indexes cover the pilot scan for usage (`organization_id, created_at`)
and cron (`org_id, started_at`). Run `EXPLAIN` on the core store before a
copy or parity pass on the other tables; the logs copies carry an
`(organization, age, id)` index for every table.

Handoff, in order:

1. Database selects the pilot organization, table and UTC cutoff day, and
   confirms LOGS_DB writer headroom. Capture the recovery point and build.
2. Ship applies logs migration `0036_event_ledgers.sql` to the writer and
   every bound partition before the API deploy. Verify the ledger, the tables
   and their organization purge triggers on each target.
3. Publish the ownerless system policy `event-ledger-archive-pilot` with
   `{"event-ledger-archive-pilot":"<pilot organization ID>"}`. Without it,
   copy and restore are refused. Clearing it is the route switch back.
4. A platform admin calls `controlPlane.stageEventLedger`
   (`POST /control-plane/retention/event-ledgers/stage`) with `action`,
   `table`, `organizationId` and `before` (`YYYY-MM-DD`, exclusive). Pass the
   returned `next` back as `after` until it is null.
   - `parity` (read-only, any organization): row counts on each side,
     `missingInLogs`, `missingInCore`, `divergentRows`, and an order-free
     SHA-256 content digest per side. Pass `totals` back as `carry`. Run it
     before the copy, after the copy and after a replay of the copy.
   - `copy`: refuses a cutoff inside the floor. Copies one page, reads it
     back from every partition and stops with a conflict on any difference.
   - `restore`: dry run unless `dryRun` is `false`. Inserts logs rows core
     lacks, never overwrites one, and reports rows a core guard rejected as
     `conflictedRows`.
5. Record migration, deployed build, parity per table, the replay and the
   restore dry run on the Work Item. Copies and applied restores write an
   `event_ledger.copy` or `event_ledger.restore` audit event in the
   organization.
6. Source retirement is a separate change. It needs the merged readers and
   guard replacements above, a restore drill that reproduces deleted rows,
   matching parity afterwards, and Database-owner acceptance on the Work.

Rollback: clear the policy to stop copies. Copies in LOGS_DB are inert until
a reader merges them; core is unchanged, so nothing needs restoring.

## Reads

Readers that can see moved rows run the same statement against both stores
(`@tedix/db/utils/log-store`): the same tenant scope, filters and cursor in
each store, dedupe by id (a row exists in both for a moment during a move),
then order, offset and limit over the merged set. Offset is never applied per
store. Covered: audit search, audit by resource, analytics audit activity and
freshness, Home run audit references, tedi observability, the runtime event
lists (`listTediRuntimeEvents`, `listKernelRuntimeEvents`,
`listTediRuntimeEventsForRouter`, transcript rows), single-event reads by id,
run artifact reads, and the organization cost ledger (`listOrgCallCostLedger`).
Cost pages are filtered and ordered in each partition, then hydrated in bounded
pages against main D1 for tedi names and reviewed provider estimates. Authority
is never copied to the logs database. Joins and compare-and-set reads stay on the main
database by design; they only ever need rows inside the keep window.

## Retention move (`move_to_logs_db`)

`d1_retention_policies` drives the job (`apps/api/src/jobs/d1-retention.ts`,
engine in `apps/api/src/services/d1-retention-archive.ts`), which runs every
15 minutes with a 60 s time budget per run. Initial policies ship in
`dry_run` and operators enable each move after the logs schema and rotation
prerequisites are installed. The `move_to_logs_db` mode, oldest rows first and capped per run by
`max_rows_per_run` (the per-run budget an operator tunes on the row), works in
pages of 500 rows read with one statement. Before allocating time, one
covering-index age probe per policy checks for rows before its cutoff.
An empty result skips pages and backlog estimates for that table; its report
has zero eligible rows and zero pages. The remaining time is shared only
among policies with expired candidates, with unused time passed on. Every
candidate table still starts at its head before resuming its saved rowid
sweep, so newly expired head rows and out-of-order old inserts are found.
Reference pins and timestamp validation still decide which candidates may
move. Each page then:

1. copies the page into `LOGS_DB` with `INSERT OR IGNORE`. The rows travel as
   one JSON array parameter per statement (about 256 KB each, expanded with
   `json_each`), so a statement stays far under D1's 100 bound-parameter cap;
   a row larger than that is bound column by column on its own;
2. reads the ids back in the same `LOGS_DB` batch, after the inserts, and
   compares every column with the rows read from the main database; a row
   with no logs copy stops the run before anything is deleted. A row whose
   logs id already holds a different version is a conflict (`conflictedRows`,
   `conflicts` in the report): the logs copy is never rewritten, the source
   version still reaches R2 in step 3, and only then is the main row
   deleted — the runtime event ledgers are mutable
   (`updateKernelRuntimeEventMetadata`, `updateTediRuntimeEventPayload`) and
   their deterministic ids can be re-inserted, so a divergence is an earlier
   copy of the same id, not a broken copy;
3. writes each organization's gzip NDJSON under
   `d1-archive/v1/<table>/<organization>/<day>/<first>-<last>-<sha256>.ndjson.gz`.
   If the encoded key exceeds R2's 1,024-byte limit, the filename is
   `sha256-<sha256>.ndjson.gz` in the same directory.
   The SHA-256 covers the compressed bytes. A replay with identical bytes
   reuses the existing object. The mover checks the object's key, length,
   SHA-256, organization and row count before purging;
4. deletes rows that still match their copied contents, cutoff and pins.
   A changed row stays in main for a later pass. Its new bytes get a new
   archive key. Deletes back off for 0.5 s, 1 s and 2 s on D1 overload.

The next page is read while the current one goes through steps 1 to 4, so a
page costs about three round trips (logs batch, R2 write, delete). The
backlog estimate runs after the moves. Each report carries `timings`
(`readMs`, `copyMs`, `archiveMs`, `deleteMs`, `estimateMs`, `pages`) so a slow
step shows up in `last_report`.

A policy row whose `keep_days` sits below the table's floor (the shipped
`audit_events` seed says 14 days against a 90-day floor) runs at the floor
and reports both values (`keepDays`, `keepDaysRow`) instead of being
refused. The daily steps of `d1-retention` do not delete
`audit_events`, `tedi_runtime_events` or `kernel_runtime_events`: these
rows leave the main database only through this engine, after a verified
copy exists.

Separately, each organization keeps its own copy of its audit trail: the
daily steps of the `d1-retention` tick write every finished UTC day to
`R2_BUCKET` as gzip JSON Lines (the `audit.export` event shape). Each object
holds up to 1,000 events: the first part uses
`audit-exports/v1/<org>/<YYYY-MM-DD>/<HH>.jsonl.gz`, followed by
`<HH>-2.jsonl.gz` and higher part numbers as needed. The tick resumes interrupted
hours, retries the last seven days, and keeps existing objects
indefinitely (`apps/api/src/services/audit-daily-export.ts`).

A run that stops anywhere leaves the main rows in place; the next tick repeats
steps 1 to 4 for the same rows (the copy is a no-op for rows already there,
the archive key is deterministic). Without the `LOGS_DB` binding the policy
reports `logs_db_missing` and changes nothing; a table the logs database does
not hold reports `logs_db_unsupported`.

Switching a table on is an operator change to its policy row, for example:

```sql
UPDATE d1_retention_policies
SET mode = 'move_to_logs_db', updated_at = CURRENT_TIMESTAMP
WHERE table_name = 'audit_events';
```

Read the first `last_report` after the switch (`movedRows`, `deletedRows`,
`stoppedBy`, `error`) before switching the next table.

### Single-row trace

The scheduled job runs every active policy and has no row selector. To prove
the path on one row, a platform admin calls `controlPlane.traceRetentionRow`
(`POST /control-plane/retention/trace-row`) with `table`, `organizationId`,
`rowId` and an optional `correlationId` (`trace-...`; generated when omitted).
It is a dry run unless `dryRun` is `false`
(`apps/api/src/services/d1-retention-row-trace.ts`).

The row must be in a `move_to_logs_db` table with an `organization_id`
column, past the policy cutoff, owned by that organization and not pinned.
Partitioned Postgres tables are refused. Otherwise the trace refuses with a
named reason and changes nothing. An applied trace runs the page fences on
that row only, stopping at the first failed step:

1. `LOGS_DB` copy and column-by-column read-back. A divergent earlier copy
   stops the trace and leaves the source for the scheduled job;
2. R2 archive with its SHA-256, confirmed by head and by reading the bytes
   back. A new object carries the correlation id in its metadata;
3. the row by id under the organization's scope in `LOGS_DB`;
4. the guarded source delete, then the same tenant-scoped read against the
   core store, which must find nothing.

The receipt names each step's result, the policy and cutoff, the core store
and the build. It is stored once per correlation id at
`d1-archive-receipts/v1/<table>/<organization>/<correlationId>/row-trace.json`;
a second trace with the same id is refused with a conflict. The same id
appears on the `d1.retention.row_trace` log line and on the
`d1_retention.row_trace.planned` or `.applied` audit event in that
organization.

## Size alert

The same tick measures both databases through D1's own
`meta.size_after` (`@tedix/db/queries/d1-size/size-probe`) and pages the ops channel
(`ops_alert_state` plus `sendOpsAlert`, the platform-health path) when the
logs database reaches 6 GB. The alert is the rotation trigger: create the next logs database, apply the logs
schema, rebind `LOGS_DB`, and keep the old database bound as `LOGS_DB_<n>`
so merged readers still query it. R2 is the permanent archive. It becomes the
read path of a sealed database that is
[retired from reads](#retire-a-sealed-database-from-reads). Plan rotation before the alert threshold when enabling a backlog.
It re-pages when the size crosses the next 0.25 GB and pages once
more on recovery. The cron receipt carries `d1LogsSizeMb`.

## Operations

The `LOGS_DB` binding belongs in the **api** Worker's private overlay and
matching product config only: audit writes from MCP, the tedi runtime and the CMS all go through
`audit/createEvent` on the API, the retention job runs on the API cron, and
every merged reader is an API query. Other Workers keep reading the main
database, which holds every row inside the keep window.

```jsonc
// Example addition to the api Worker's d1_databases (placeholders only).
{
	"binding": "LOGS_DB",
	"database_name": "public-installation-logs",
	"database_id": "00000000-0000-0000-0000-000000000000",
}
```

Steps, in order:

1. Create the logs database in the EU jurisdiction:
   `wrangler d1 create <logs-database-name> --jurisdiction=eu`.
2. Bind it (step 4); the release applies the logs schema. The logs schema
   is its own append-only chain in `packages/db/logs-db/migrations`, recorded in
   each database's `tedix_logs_migrations` ledger
   (`packages/db/logs-db/wrangler.jsonc` is the example config). The operator's
   release pipeline (Ship) applies pending logs migrations to `LOGS_DB` and every
   `LOGS_DB_<n>` and `DELETION_LOGS_DB_<n>`, one database at a time, in its serialized migration step before
   any Worker deploys. A commit under that directory is a migration commit, and
   every api release checks the logs ledgers, so a newly bound database is
   migrated before the api deploys against it. It refuses a ledger that does
   not match the files, and a database that has tables but no ledger. Never
   apply logs migrations or the main migration chain to a logs database by hand.
3. Apply the main-database migration `shared_workflow_sources` through the
   normal release.
4. Add the `LOGS_DB` binding to the api overlay and release. From that deploy
   on, the logs database holds the delivered audit projection and the merged
   readers are active.
5. Watch one `d1-retention` receipt (`d1LogsSizeMb`,
   each table's `dry_run` report), then switch tables to `move_to_logs_db`
   one at a time with the `UPDATE` above.

Removing the binding restores main-only behaviour; it does not copy rows
back, so rows already moved stay in the logs database and in R2.

## Rotation before retention activation

The API discovers `LOGS_DB` and numbered historical bindings dynamically.
Numbered bindings are read-only in application code; only `LOGS_DB` receives
new telemetry and retention copies. Before enabling a backlog that could take
the writer past 6 GB:

1. Create the next EU logs database. The release applies **all** logs
   migrations to it and keeps every historical database that merged readers can
   visit current (see Operations, step 2). A new database with no tables takes
   the whole chain. Never apply the main migration chain to logs.
2. Keep existing `log_partition.from_ts` bounds broad enough for historical
   backfill, not merely the day the partition was created. Logs migration 0038
   gives a database without a directory row one active row from 1970, so
   every logs database has exactly one row and readers reject a missing one.
   A new active partition must also cover dates older than its creation time,
   because retention copies old rows.
3. In the private API overlay, bind the previous writer under the next unused
   `LOGS_DB_<n>` name and point `LOGS_DB` to the new database in the same release.
   Preserve all earlier numbered bindings. Never point an existing numbered
   name at another database: Home reconciliation keeps each sealed range it
   read for up to 7 days in the organization's kernel object, and the billing
   overview and Gateway cost ingestion share them between API isolates for up
   to 7 days in `IDENTITY_ROUTING_KV`. Add the corresponding placeholder
   binding in `apps/api/wrangler.jsonc` only after validating and landing the
   matching private ops overlay. The product commit needs
   `Ops-Overlay: <full ops commit SHA> apps/api/wrangler.jsonc`.
4. Drain invocations of the previous deployment before sealing the old
   partition. Preserve its lower bound and set an inclusive upper bound
   covering every stored event; a wrong bound hides rows. Do not skip the
   seal: readers re-read an active range every 30 seconds and search it for
   every old reply, and waking a multi-gigabyte partition that has been idle
   for 70 seconds or more takes about 8 seconds (see
   [the measurements](platform/observability.md#a-slow-call-whose-sql-took-under-1-ms)).
   Once sealed, Home reconciliation saves the range and asks the partition only
   once for a reply it does not hold.
5. Release the activation migration only after the logs migrations and new
   bindings are installed. Read the engine's own `d1.retention.run` and
   `last_report` records for moved/deleted counts and errors. Production row
   counts and historical read acceptance are separate lead-session checks.

## Retire a sealed database from reads

A sealed database can leave the readers once every table they use is in the R2
archive (`packages/db/scripts/sealed-log-archive.ts` builds and verifies it).
Rename its binding from `LOGS_DB_<n>` to `DELETION_LOGS_DB_<n>`; do not delete
the binding or the database.

- Readers match only `LOGS_DB*`, so the new name takes the database out of
  every query. The archive reader skips a partition while its database is
  bound under a reader name, so rows are never counted twice and the rename is
  what switches readers to the archive.
- Deletion of an organization or a tedi still erases rows in the database. It
  refuses a deletion-only binding whose partition is not sealed.
- Requests, crons, queues, workflows and kernel work all attach the archive
  (`apps/api/src/services/api-log-archive.ts`). A reader of `partitions` that
  ignores `archives` loses the old rows, so check for one first.
- A lookup by trace, execution or app ID scans only the newest archived rows
  and says from which date it searched.
- Before the rename, compare the database's Time Travel bookmark with the one
  taken for the archive snapshot. A later write is not in the archive.

The rename needs the same `Ops-Overlay` pair as a rotation. The way back is the
old name in both places; no data moves either way.

## Call-cost reader boundary

The main floor is 90 days (20 Nov 2026; it was 400). Every main-only reader
below looks back at most 45 days, and billing still joins source calls to
main-only authority in a single statement or batch:

- `unsettled-gateway-calls.ts` scans insertion-order settlement watermarks,
  and `unrecorded-provider-usage.ts` finds calls that lack provider-usage
  records. Moving pending rows would silently remove work from those queues.
  `call-cost-retention-sample.ts` checks for pending settlement before removal.
- `billing/health.ts` joins reservations, charges and quarantines for settlement
  health. `billing/provider-reconciliation.ts` compares charges with provider
  costs and records the result. `billing/provider-cost-evidence.ts` verifies
  source snapshots and approval/admission authority in the same database.
- `billing/cost-rollups.ts` rebuilds a closed day's aggregates with a main D1
  delete/insert-select batch. Usage windows fold days without a stored rollup at
  read time, including calls that moved to a logs database or the archive.
- `tedi-usage.ts` serves 30-day freshness, admission budgets, anomaly windows
  and per-tedi totals/history; `work-agent-sessions.ts` joins costs to recent
  lane sources. `usage-ledger.ts` supports arbitrary billing windows and now
  merges archived partitions. `billing/provider-usage.ts` uses its own provider
  usage ledger; its mention of call costs is explanatory. `tedis.ts` and
  `catalog/change-tracking.ts` mention the table only in comments.

The call-cost pilot copies unattributed Workers AI gateway rows past the
90-day floor when the provider's reported charge is present and matches the
recorded cost. An explicit provider-reported zero qualifies. Pending receipts
and estimated costs, rows with organization or execution attribution, and
provider-unit settlement stay in core. Exact spend and reconciliation still
read their core ledgers during overlap. The original gateway log ID remains
unique in core, so a replay during the copy or after it cannot insert a second
call. Analytics Engine serves aggregate telemetry.

The pilot requires separate policy activation after the copy-capable API is
deployed and Database confirms headroom on the active LOGS_DB partition.
Use the approved migration path to set only the `tedi_call_costs` policy to
`copy_to_logs_db` and set a bounded `max_rows_per_run`. Verify the previous
policy value and read back the applied policy. The legacy `move_to_logs_db`
policy is refused for this table on the copy-capable build. The pilot has no
schema migration. Turn the policy `off` to stop the pilot or before rolling
back the API.

Compare copied IDs and all row fields in LOGS_DB, confirm the verified R2
receipt under `_platform`, and compare exact spend and reconciliation across
interruption and replay. In the pilot report `archivedRows` counts rows
confirmed in both destinations and `deletedRows` must stay zero. A divergent
LOGS_DB copy stops the pilot's table pass. Check historical call-cost rows
already moved under the former policy separately when measuring parity.

### Read-only pilot checks

Register `read_platform_call_cost_parity` as a read-only RPC tool for the
checker's Connect organization, backed by
`connections/readPlatformCallCostParity` and scoped to `connections.read`.
Platform operators publish an active, ownerless **system** policy pack with
slug `platform-call-cost-parity` and a definition of this shape:

```json
{
	"platform-call-cost-parity": {
		"organizationId": "<checker organization ID>",
		"checkWorkItemIds": ["<independent Check Work Item ID>"]
	}
}
```

The runner needs an active `production-read` capability link and its own active
admitted Attempt on a listed Check. Pass `workItemId` and `attemptId` to read
policy state, including `off`, the effective keep window, and archive and
deletion totals. Optional arguments:

- `archiveDay` (`YYYY-MM-DD`) lists up to 20 objects under that day's
  `_platform` prefix. A truncated list is a sample.
- `row: { id, archiveKey? }` checks that one unattributed platform row is still
  in core, compares all its columns with the active `LOGS_DB` copy and, if a
  key is supplied, the checksum-verified R2 object. Use the core fingerprint
  and `gatewayIdentity: "same_row"` before and after a separately authorized
  replay. The read neither originates a replay nor proves that one occurred.
- `billing: { periodStart, periodEnd, providerResource? }` reads exact core
  spend for unattributed Workers AI calls over a UTC date window of at most
  31 days, start inclusive and end exclusive. It also reads the stored Workers
  AI reconciliation receipt for the exact date window and provider resource
  (default empty). The receipt can cover a broader ledger than the
  unattributed spend total. A missing receipt is reported as `null`.

An unavailable binding, a missing row, and divergent values are distinct.
Read observations are not an atomic snapshot across stores. Compare the
same row and window over repeated reads, and attach the results to the Check
as Work evidence. The tool does not change retention, replay ingestion,
reconcile billing, or write Work evidence.

### Settled organization call costs

The billing tick queues a copy in the same core batch as legacy reservation
settlement for one pilot organization. The first cohort is successful Workers
AI Gateway token calls with no tedi, an explicit provider cost (including
zero), and a matching core charge and settled reservation. Provider-unit calls,
wallet settlements, and quarantines are outside this cohort. Core remains the
authority for charges, invoice meter exports, price corrections, rollup
rebuilds, and the Gateway replay key. The organization ledger deduplicates
copies by call ID.

Apply the core archive-outbox migration and logs migration
`0028_call_cost_organization_purge_fences.sql` before activation. Apply the
logs migration to the writer and every readable partition. After the API
build is live and Database confirms writer headroom, publish the ownerless
system/shared policy `settled-org-call-cost-archive` with
`{"settled-org-call-cost-archive":"<pilot organization ID>"}` as its definition.
Revoking the policy pauses new copies and the drain. Keep the same organization
selected through the pilot to drain its pending entries.

Each billing tick can copy up to 20 queued rows into LOGS_DB and R2. The tick
reports `settledCallCostsArchived` after both copies are verified, or
`settledCallCostArchiveFailed` when the drain fails. Failed batches stay
queued for the next tick. R2 holds one checksum-addressed object per call
under the organization's `d1-archive/v1/tedi_call_costs/` prefix. The logs
writer compares all fields and reports any divergence without overwriting it.

Compare provider cost, tokens, the exact organization ledger, and the Stripe
meter export before and after a replay. Check the same call ID in core,
LOGS_DB, and the decoded R2 object. Source retirement is a separate step
requiring Database-owner authorization, exact parity over all partitions,
tested restore, and a replay fence that survives removal of the core row.

## Gadget execution bodies

The `d1-retention` tick moves gadget execution inputs and outputs to `R2_BUCKET`
after seven days, measured from completion or, for historical terminal receipts
without a completion time, creation. The cutoff is midnight UTC. Queued,
running, paused and approval-waiting executions stay inline.

Each gzip object under `os-gadget-executions/v1/` contains the original input
and output strings. Its key includes the organization and SHA-256 digest. The
job reads the object back and checks its size and digest before a conditional
update clears the inline fields and records `body_r2_key` and `body_bytes`.
Changed rows stay inline. Receipt metadata stays in main D1, including the
small trace fields needed for filtering and ordering before pagination.
Execution get and list restore the bodies from R2; missing or corrupt objects
fail the read rather than returning an empty result. Existing workspace-output
pointers keep their read path.

The oldest-first partial index limits each tick to 500 receipts and 30 seconds
of body work. Later ticks continue the backlog. R2 objects and receipt rows are
retained. The tick reports `gadgetBodiesOffloaded` and
`gadgetBodyBytesOffloaded`; those byte counts measure uncompressed body JSON,
not a promised reduction in the database file size. Production uses the EU R2
binding. Release the schema migration and reader together, then verify old
inline bodies, historical reads and provider-reported D1 size separately.

## Capacity

With the supplied measurements (audit 70 MB/day, 95 % `mcp.tool.execute`;
tedi runtime 16 MB/day; kernel 18 MB/day; artifacts 36 MB/day; workflow source
about 9 MB/day): the write redirect removes about 66 MB/day of audit growth,
R2 bodies and shared workflow source up to 45 MB/day, so the main database
grows by roughly 0.03 to 0.05 GB/day instead of 0.15 to 0.2 GB/day from these
classes. Once every table is in `move_to_logs_db` with a 14-day window, the
main database holds a bounded 14 days of runtime, kernel and artifact rows
(about 0.5 GB at today's rates) and its remaining growth is business data.
These are projections; the retention receipt reports the measured sizes.
