---
title: "Investigating slow Work reads"
description: "Investigating slow Work reads"
---

# Investigating slow Work reads

Core data is in Postgres. D1 holds only the log databases (audit and telemetry
history), so D1 below means those.

Use operator-authorized, read-only Workers Observability and D1 Query Insights
access for the exact installation. Keep credentials, installation identifiers,
raw query text, bind values and customer content outside this repository. The
product configuration is an example, not an installation inventory.

## Correlate a report

Open **Details** beside a failed Activity or Decisions read and copy its support reference.
API and MCP HTTP errors carry the trace ID in the second field of `traceparent`; oRPC errors also carry
`json.data.traceId`. MCP tool failures carry `_meta["com.tedix/traceId"]`, including
failures transported with HTTP 200. Search Workers logs for that identifier. Generated
references are diagnostic metadata and confer no access. Input headers are
validated before they can become references.

The API emits `tedix.api.procedure` with a fixed `procedure`, `status`, `code`,
`durationMs` and correlation identifiers for every failed call. It does not log
most successful calls.

`core_store_scope` shows the database load of one request, job or Durable Object
call. It is logged when a scope runs 8 or more queries, lasts 1.5 s or more, or
its request takes 800 ms or more. Its fields separate the possible causes:

- `queries` and `wallMs`: how much work the scope did.
- `slowestStatementMs` and `slowestStatement`: one slow statement.
- `maxDispatchWaitMs`: the wait for a connection.
- `isolate` and `isolateAgeMs`: work that ran together in a new isolate. Quieter
  scopes in an isolate younger than 10 s log `new_isolate_scope`.

`label` names the caller. Failed core queries log `db.query.failed`.

`db.request` covers the log databases only. It is logged with the trigger,
statement count, D1 wall time, known rows and rows returned when a request, job
or queue run crosses a threshold (`packages/db/src/d1-ledger.ts`). D1 `raw()`
and `first()` return no row metadata, so its row counts are partial. Do not add
a second SQL execution to measure a read.

## Find the expensive queries

For a core read, group `core_store_scope` by `label` and `slowestStatement`, then
run `EXPLAIN` on a test Postgres with the core migrations
(`TEST_POSTGRES_URL`, see [the API README](../../../apps/api/README.md)).

For a log database:

1. Select the incident window in D1 Query Insights and the correct database.
2. Rank query shapes by **total rows read**, then total duration. Retain calls,
   total rows read/written and duration. Divide totals by calls for per-call
   costs and by window minutes for window-average rates. Averages are not peaks.
3. Match the shape privately to its query owner under `packages/db/src/queries/`.
   Inspect the actual parameter predicates, ordering and cursor bounds.
4. Run read-only `EXPLAIN QUERY PLAN` for the exact shape and representative
   parameters. Look for bounded `SEARCH ... USING INDEX` steps, and verify the
   join order. An index existing does not prove the planner uses it; a seek on
   organization alone may still read all tenant history repeatedly.
5. Exercise the real query owner through `createD1Facade` and capture its plans.
   Assert the required bounded seeks or materialization. Demonstrate that removing
   the relevant index or window makes the assertion fail. Keep sample data fictional.

## Trace an overload burst

`D1 DB is overloaded. Too many resources consumed within a 10 second window`
means D1 throttled the database after about ten seconds of CPU and memory use
inside a ten-second window. While it is throttled, every request fails, so the
routes in the error logs are victims. Find what ran just before the first error:

- The D1 queries dataset (`events.d1Queries` through the SQL API) holds one row
  per statement with time, rows read, written and returned, duration and replica
  role. Group by 10-second interval to find the heavy window, then by query. It
  is sampled, so one rare heavy statement can be missing.
- The account audit log for D1 lists every query sent over the HTTP API
  (wrangler, the Cloudflare CLI, deploy scripts) with its exact duration,
  rows read and sender. It is not sampled.
- Workers Logs: `db.request` lines name the route or job. Count distinct requestIds, not log lines.

Rows read understates cost when a scan touches large columns stored before the
filtered or sorted ones, such as a body or metadata column.

Never run a heavy ad-hoc query against the production primary while you
investigate: one 5-second `count(*)`, `sum(length(...))` or a filter on an
unindexed column is enough to throttle production. Use the datasets above, run
`EXPLAIN QUERY PLAN` before any remote read, and run unavoidable scans against
a Time Travel restore or copy.

### A slow call whose SQL took under 1 ms

`db.query.slow` times the whole native call. Before you add an index, find the
same statement in `events.d1Queries` at the second the warning was logged. If
its `queryDurationMs` is a few milliseconds or less, the time went on waking an
idle database and a faster query will not help.

A log database that has been idle for more than about 70 seconds can take
seconds to answer its first call, and the wait grows with file size: a median of
about 8 s for databases of 6 to 7 GB and 2 s for one of 1.2 GB. Cloudflare evicts
an idle Durable Object after 70 to 140 seconds; that D1 follows the same rule is
our inference, not confirmed by Cloudflare. Calls that arrive during a wake all
finish together when it ends. The dataset drops rows under load, which can make a
busy database look idle, so use only stretches where every row has
`sampleInterval` 1.

- An index, smaller batches or Worker placement cannot shorten a wake.
- A timeout with a retry does not help: the retry waits for the same wake, and
  the first write may still commit.
- Avoid the read. Pass time bounds so readers skip sealed log partitions, and
  reuse saved partition ranges (see [D1 log storage](../d1-log-storage.md)).

Existing incident regressions live in
`apps/api/src/jobs/commitment-wakes.test.ts` and
`packages/db/src/queries/memory-graph.lesson-evidence.test.ts`. They run in their
workspace suites and cover the materialized polling window and exact evidence
target seek. Preserve these checks when modifying either owner.

## Count failures separately from log samples

Workers Observability calculations can group `count` by
`$workers.event.request.url` and `$workers.event.response.status`, filtered to
the selected service and status >= 400. Restrict to `/rpc/` for procedure
failures; rejected scanner probes at other paths are a different workload.
Group API and OS proxy observations separately so one request is not counted
twice. Strip tenant hosts and URL parameters before recording findings.

Record the exact time window, group limit and adaptive sampling level.
Event samples and top-N groups are not a complete census. Correlate 500s with
their underlying errors before attributing them to a database overload.
A health endpoint returning 200 does not demonstrate successful authorized reads.

## D1 invocation analytics

The API, MCP and tedi-runtime Workers support an optional `D1_REQUESTS` binding.
When bound, every completed `withD1Ledger` invocation attempts one Analytics Engine
write, including empty ledgers and handled D1 overloads. Missing bindings are a no-op;
a failed analytics write never fails the request. An invocation terminated by
the platform before its `finally` runs cannot write a point.

`index1` is the route label with UUID, long hex and numeric path segments
replaced by `:id`, limited to 96 UTF-8 bytes. `blob1` is the normalized label,
`blob2` the Worker, `blob3` the outcome (`refused` for any observed D1 overload,
then `error` for an uncaught invocation error, otherwise `ok`), and `blob4` the
organization if already known. `double1` through `double7` are statements,
D1 wall milliseconds, known rows read, known rows written, maximum concurrent
D1 calls, statements served by a replica and statements with a known server. SQL, bind values and query shapes are never sent. Row counts have
the same missing-metadata limitations described above.

Nested job ledgers inherit their ingress sink and emit their own labels. They
measure their own statements; do not interpret their data points as additional
HTTP requests. Durable Object reconciliation supplies its own sink because the
caller context does not cross that boundary.

Run this saved query through the Cloudflare Analytics Engine SQL API to rank
labels by total D1 wall time in each hour. Replace `public_installation_dataset`
with the private installation dataset outside this repository:

```sql
SELECT
  toStartOfHour(timestamp) AS hour,
  blob2 AS worker,
  blob1 AS label,
  SUM(_sample_interval * double2) AS d1WallMs,
  SUM(_sample_interval * double1) AS statements,
  SUM(_sample_interval) AS invocations
FROM public_installation_dataset
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
GROUP BY hour, worker, label
ORDER BY hour DESC, d1WallMs DESC
LIMIT 1000
```

[Analytics Engine samples writes and queries](https://developers.cloudflare.com/analytics/analytics-engine/sampling/),
so weighted sums are estimates when `_sample_interval` exceeds one.
