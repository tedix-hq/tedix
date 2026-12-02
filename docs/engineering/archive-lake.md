# EU archive lake

Schedule `bun scripts/db/archive-lake.ts` at 02:15 UTC daily in the private
ops scheduler, with a single active run. Start with one manually triggered
run to backfill existing chunks. Configure the scheduler to retain the run
manifest key and alert on a failed command, missing coverage for an expected
table, or a missing Work completion snapshot. Live provisioning requires
owner approval for the EU destination and the source credential. Use
private ops configuration for these values.

- Set `CLOUDFLARE_ACCOUNT_ID`, `LAKE_ARCHIVE_BUCKET`, and `LAKE_PARQUET_BUCKET`.
  Both buckets must have the EU jurisdiction. The job uses the EU S3 endpoint.
- Supply the archive bucket's Object Read Only credentials through
  `LAKE_ARCHIVE_ACCESS_KEY_ID` and `LAKE_ARCHIVE_SECRET_ACCESS_KEY`.
- Give the job separate Object Read & Write credentials scoped to the lake
  bucket through `LAKE_PARQUET_ACCESS_KEY_ID` and
  `LAKE_PARQUET_SECRET_ACCESS_KEY`. Give analytics consumers a separate
  read-only lake credential. The lake contains copies of raw archive rows.

The job lists the source table prefixes on every run. Late chunks enter the
correct UTC day using each row's timestamp. The source key supplies the
expected compressed SHA-256 and first and last IDs. The job verifies those,
then verifies each written Parquet file by reading back its digest, row
count, rowids and raw rows. `lake/v1/_sources/` holds individual verified
chunk receipts with the input digest, output digests, counts and rowid
bounds. Rowids can have gaps and can appear out of order. Use the actual
count, rather than subtracting the bounds.

Reruns reuse verified chunk receipts. A failed chunk write has no receipt
and replays to the same filenames. Keep source objects and all lake files
referenced by receipts for the same coverage window. The final
`lake/v1/_runs/` manifest reports daily archive and Parquet counts for the
source keys listed during that run, using previously verified receipts for
unchanged chunks. A table with zero source objects has unknown coverage.

The paced exporter stores each page in its cursor before writing any chunk.
A retry publishes the saved bytes, then reads the next page. The converter
rejects duplicate rowids across chunks of the same paced table and binding.
If an old export already contains overlapping chunks, reconcile that source
and its derived files before using the affected partitions.

For acceptance, download the private lake prefix and use each receipt's
Parquet SHA-256 to confirm the downloaded bytes. Compare the run manifest
against DuckDB counts grouped by `day` for each of the requested tables. For
example, from the root of the downloaded mirror:

```sql
SELECT day, count(*) AS parquet_rows
FROM read_parquet('lake/v1/audit_events/day=*/*.parquet', hive_partitioning = true)
GROUP BY day ORDER BY day;
```

Run `scripts/db/archive-lake-analytics.sql` in DuckDB from that mirror to
query weekly organization costs, tedi and model costs, and completed Work
items per organization per week. Cost queries use archived calls with a
usable estimated cost. They collapse repeated identical call costs and
report a conflict if eligible versions of a call disagree.

DuckDB and the archive conversion step need only object storage. Coverage for
`tedi_call_costs`, `audit_events` and `tedi_usage_events` depends on the
retention writer and any separately authorized, paced `LOGS_DB` export.
Rows written directly to `LOGS_DB` may be missing until that export runs.
For Work throughput, run the paced export for the frozen main D1
`work_events` and set `LAKE_WORK_POSTGRES_READ_URL` in private ops to an
authorized read-only connection to the EU Postgres standby. The job
publishes a fresh snapshot of completion events with only organization ID,
Work item ID, and timestamp. Use the snapshot digest in the run manifest
to verify the mirrored file. DuckDB combines the two sources and counts
each Work item once per organization and UTC week.
