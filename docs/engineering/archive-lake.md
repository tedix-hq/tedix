---
title: "EU archive lake"
description: "Schedule EU archive exports, verify receipts and replay archived data."
---

# EU archive lake

Schedule `bun scripts/db/archive-lake.ts` at 02:15 UTC daily in the private
ops scheduler, with a single active run. Start with one manually triggered
run to backfill existing chunks. Run the job in the EU with DuckDB on `PATH`.
Configure the scheduler to retain the JSON receipt and alert on a failed
command. Live provisioning requires owner approval for the EU destination
and the source credentials. Use private ops configuration for these values.

- Set `CLOUDFLARE_ACCOUNT_ID`, `LAKE_ARCHIVE_BUCKET`, and `LAKE_PARQUET_BUCKET`.
  Both buckets must have the EU jurisdiction. The job uses the EU S3 endpoint.
- Supply the archive bucket's Object Read Only credentials through
  `LAKE_ARCHIVE_ACCESS_KEY_ID` and `LAKE_ARCHIVE_SECRET_ACCESS_KEY`.
- Give the job separate Object Read & Write credentials scoped to the lake
  bucket through `LAKE_PARQUET_ACCESS_KEY_ID` and
  `LAKE_PARQUET_SECRET_ACCESS_KEY`. Give the replay step an approved, separate
  lake-only Object Read Only credential through `LAKE_REPLAY_ACCESS_KEY_ID`
  and `LAKE_REPLAY_SECRET_ACCESS_KEY`. The lake contains copies of raw archive
  rows.
- Set `LAKE_EXPECTED_D1_BINDINGS` to the comma-separated approved bindings:
  `LOGS_DB` and every approved `LOGS_DB_*` shard. The job refuses `DB`, the
  retired main D1 database. Set
  `LAKE_EXPORT_D1_DATABASES` to the binding-to-database map for that exact
  set and `LAKE_EXPORT_D1_API_TOKEN` to the approved export credential.
- Supply `LAKE_WORK_POSTGRES_READ_URL` with the approved standby connection
  described below, and pin `LAKE_SOURCE_COMMIT` to the source being run. The
  export needs this connection, also with `--partial`.

The job lists the source table prefixes on every run. Late chunks enter the
correct UTC day using each row's timestamp. The source key supplies the
expected compressed SHA-256 and first and last IDs. The job verifies those,
then verifies each written Parquet file by reading back its digest, row
count, rowids and raw rows. Retention keys written before 21 November 2026
name only the first and last rowids and carry no digest; those written before
4 November also have no organization folder, so each row's organization comes
from the row. For these keys the receipt records the digest the job read. `lake/v1/_sources/` holds individual verified
chunk receipts with the input digest, output digests, counts and rowid
bounds. Rowids can have gaps and can appear out of order. Use the actual
count, rather than subtracting the bounds.

The job processes up to 16 objects at once when writing export chunks,
reading receipts or converting chunks; the next object starts as soon as
one finishes. The paced export reads the D1
databases side by side. Within one database, tables run in turn, smallest
rowid span first, and each page read starts at least 1 s after the previous
read ended, so writing a page to R2 overlaps the pause.
`LAKE_EXPORT_TIME_BUDGET_MINUTES` (default 60) bounds the export. Each
database shares the time left equally among its remaining tables, so time
a small table does not use goes to a larger one. A table that runs out stops
with `time_budget`, like `page_budget`, and its cursor resumes next run.
Either stop fails the replay, because the run did not cover the table.

The run log reports cursor, high water, rowid span left, pages, rows, D1
read time and R2 write time for each binding and table. Each receipt read
and chunk conversion logs elapsed time and row count using a hash of the
source key. Conversion lines include separate conversion and receipt write
times. Table summaries include the receipts reused or read, converted rows,
and median, 95th percentile and slowest chunk time. The manifest records
the table summaries under `timings`.

After read-only replay passes, the job publishes one index object per table
under `lake/v1/_source_index/<run>/` and moves
`lake/v1/_source_index/latest-verified.json` to them, with each object's
SHA-256. The next run checks those digests and uses the indexed receipts to
carry forward immutable files for the source keys it lists. It reads
individual receipts for keys the verified index does not cover. A missing
or mismatched index falls back to reading individual receipts.

The job resends a D1 read, an R2 request or the standby read that fails,
for example on a dropped connection, a few times before it ends the run.
Reruns reuse verified chunk receipts. A failed chunk write has no receipt
and replays to the same filenames. Keep source objects and all lake files
referenced by receipts for the same coverage window. The final
`lake/v1/_runs/` manifest lists the exact Parquet keys, digests and rowid
bounds for that run and reports daily archive and Parquet counts using
previously verified receipts for unchanged chunks. A table with zero source
objects has no Parquet files; the replay and DuckDB accept it as empty only
when every paced export in the run finished. Keep the manifest and the files
it names for as long as the run needs to be reproducible.

Audit timestamps are stored in Parquet as epoch seconds. The converter also
accepts legacy epoch milliseconds and ISO timestamps and preserves the
input in `raw_json`. Rows with missing or invalid audit timestamps go into
compressed NDJSON files under `lake/v1/_rejects/audit_events/`. The manifest's
audit table entry lists each rejects file with its source key, digest and row
count, and reports their sum as `rejectedRows`. Replay verifies those files and
includes the total in its receipt.

The paced exporter stores each page in its cursor before writing any chunk.
A retry publishes the saved bytes, then reads the next page. The converter
rejects duplicate rowids across chunks of the same paced table and binding.
If an old export already contains overlapping chunks, reconcile that source
and its derived files before using the affected partitions.

### Tedix verification receipts

Set `LAKE_SOURCE_COMMIT` in the private scheduler from the exact full Tedix
source SHA it runs. When releasing the schedule, post a receipt on the
verification Work Item readable by the checker through Tedix. Include the
private scheduler release ID and deployment time in UTC, the pinned source
SHA, the UTC schedule, and the owner-approved list of expected D1 bindings
(`LOGS_DB` and any `LOGS_DB_*` shards). Cite the approval and
attest the EU jurisdiction and approved scopes for the archive reader, lake
writer, paced D1 exporter, standby reader, and dedicated lake replay reader.
Publish role descriptions and approval references; keep credentials and
provider administration in private ops.

The scheduled command exits successfully only after a read-only replay of
the manifest it just wrote. Post its `replay: "passed"` JSON with the release
ID and scheduled execution ID on the verification Work Item. The JSON
identifies the source commit, UTC start and completion, exact manifest key
and SHA-256, paced export results and replay checks. A manifest can exist
after a failed replay; its presence alone does not demonstrate success.
Use `--partial` only for manual conversion or backfill when full inputs
are unavailable; it does not produce a nightly receipt.

An approved EU replay environment can recheck the exact receipt:

```sh
bun scripts/db/archive-lake-replay.ts \
  "$source_commit" "$manifest_key" "$manifest_sha256" LOGS_DB
```

Pass the full binding list from the release receipt, including all additional
shards. Receipts from before the main D1 database retired also list `DB`; pass
it for those runs. Configure `CLOUDFLARE_ACCOUNT_ID`, `LAKE_PARQUET_BUCKET` and the
approved lake-only Object Read Only `LAKE_REPLAY_ACCESS_KEY_ID` and
`LAKE_REPLAY_SECRET_ACCESS_KEY` in that environment. The replay reads only
the named manifest and the Parquet and reject keys it pins. It verifies the manifest
digest and source revision and rejects missing or incomplete paced exports.
It downloads the Parquet files 500 at a time, one request per file, checks
each batch in DuckDB and deletes it before the next, so the lake can be larger
than the runner's disk. Files for `tedi_call_costs` and `work_events` stay on
disk until the closing report has read them. DuckDB does not read the lake over
the network: it needs several small requests per file, which took more than
four hours for 50,000 files. The log reports files checked, download time and
check time after each batch. Do not attach the Parquet files, raw report
results, or credentials to Work.

### Manual analytics

Verify the manifest SHA-256 against the scheduler receipt.
Download the manifest and the files it names from the private EU lake using
the lake read-only credential, preserving object keys as paths. From the
root of the mirror, set the path of that run's manifest and run DuckDB:

```sh
cat /path/to/tedix/scripts/db/archive-lake-{files,analytics}.sql |
  duckdb -bail -cmd "SET VARIABLE lake_manifest = 'lake/v1/_runs/YYYY-MM-DD/RUN-ID.json'"
```

The SQL checks file digests, counts and rowid bounds before reporting daily
archive and Parquet counts by table and source store. It rejects a run with
missing table files, missing export or Postgres results, or a paced export
that exhausted its page budget. It then reports weekly organization costs,
tedi and model costs, and completed Work items per organization per week.
Cost queries use archived calls with a usable estimated cost. They collapse
repeated identical call costs and report a conflict if eligible versions of
a call disagree.

DuckDB and the archive conversion step need only object storage. Coverage for
`tedi_call_costs`, `audit_events` and `tedi_usage_events` depends on the
retention writer and any separately authorized, paced `LOGS_DB` export.
Rows written directly to `LOGS_DB` may be missing until that export runs.
For Work throughput, set `LAKE_WORK_POSTGRES_READ_URL` in private ops to an
authorized read-only connection to the EU Postgres standby with `SELECT`
only on the `archive_lake.work_completions` view (`org_id`, `work_item_id`,
`occurred_at` of `work.completed` events). The EU primary already has this
view and the standby reader's grants, created by hand under Work cd0dbfa3.
The view arrives with the ordinary schema rollout: the regular core migration
`20261209093906_archive-lake-work-completions` creates it only where it does
not exist, so Ship's apply leaves the production view, its owner and its
grants unchanged. The view alone grants no one access. Only the standby
reader role and its `SELECT` grant on the view need owner approval; in a new
installation, create that role and grant it after the rollout. The job
publishes a snapshot of completion
events with only organization ID, Work item ID, and timestamp. The snapshot
key includes the Parquet digest and is recorded in the run manifest. DuckDB
reads that exact snapshot, combines it with the `work_events` chunks exported
before the main D1 database retired, and counts each Work item once per
organization and UTC week.

The same connection gives `tedi_usage_events` rows their organization, because
those rows name only a tedi. The job reads it from a second view,
`archive_lake.tedi_organizations`, with exactly two columns: `id` and
`organization_id` of `public.tedis`. No migration creates this view. The
installation's owner creates it on the primary and grants the standby reader
role `SELECT` on it. Before exporting anything, the job checks that it can read
the view and that the view has rows. If not, it stops with
`Cannot read tedi organizations`, exports nothing and leaves the cursors where
they were. Only a tedi that no longer exists files its rows under
`_unattributed`.
