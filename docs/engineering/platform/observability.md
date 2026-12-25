---
title: "Investigating slow Work reads"
description: "Investigating slow Work reads"
---

# Investigating slow Work reads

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
`durationMs`, correlation identifiers and D1 counters. Errors are always logged.
Successful calls are sampled at 1%, except heavy ones: 25 or more statements,
5,000 or more known rows read, or 2 s or more. Those are always logged with
`heavy: true`. Scheduled and queue invocations log `db.request` with their
trigger, statement count, D1 wall time, known rows and rows returned when they
cross similar thresholds. The counters cover the procedure's shared
request session, including authorization performed inside that procedure.
They exclude other clients, other requests and later background work.

`d1Queries` counts statements, including each statement in a batch.
`d1KnownRowsRead` and `d1KnownRowsWritten` sum D1 result metadata.
`d1QueriesWithoutMeta` makes missing costs explicit: D1 `raw()` and `first()`
return no metadata, and failed statements may not return any either. Drizzle
uses `raw()` for many reads. These are partial row-cost counters, never a total
rows-read estimate. Use Query Insights for those missing costs. Do not convert
returned result lengths into rows scanned or add a second SQL execution to
measure a read. Logs contain no SQL, parameters, request or response bodies.

## Find the expensive queries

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
- Workers Logs: `heavy` procedure lines and `db.request` lines name the route or
  job. Count distinct requestIds, not log lines.

Rows read understates cost when a scan touches large columns stored before the
filtered or sorted ones, such as a body or metadata column.

Never run a heavy ad-hoc query against the production primary while you
investigate: one 5-second `count(*)`, `sum(length(...))` or a filter on an
unindexed column is enough to throttle production. Three bursts on
24 November 2026 were diagnostic queries. Use the datasets above, run
`EXPLAIN QUERY PLAN` before any remote read, and run unavoidable scans against
a Time Travel restore or copy.

### A slow call whose SQL took under 1 ms

`db.query.slow` times the whole native call. Before you add an index, find the
same statement in `events.d1Queries` at the second the warning was logged. If
its `queryDurationMs` is a few milliseconds or less, the time went on waking an
idle database and a faster query will not help.

Measured on the core D1 from 18 to 25 December 2026, by time since it last ran
a statement:

| Idle time before the call | Calls that then waited over 1 s |
| ------------------------- | ------------------------------- |
| Under 60 s                | about 0.1%                      |
| 60 to 70 s                | 0 of 451                        |
| 70 to 200 s               | 12%                             |
| 200 to 600 s              | 27%                             |

The dataset drops rows under load, which can make a busy database look idle.
The same steps appear in the stretches where every row has `sampleInterval` 1;
use only those stretches when you repeat this.

Cloudflare evicts an idle Durable Object after 70 to 140 seconds, and D1
databases start behaving this way at the same point. That D1 follows the same
rule is our inference; Cloudflare has not confirmed it. The wait grows with file
size: a median of about 13 s for the 9.3 GB core database, 8 s for log databases
of 6 to 7 GB and 2 s for one of 1.2 GB. Calls that arrive during a wake all
finish together when it ends.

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
their underlying errors before attributing them to the known 503 incident.
A health endpoint returning 200 does not demonstrate successful authorized reads.

## Alert follow-up

A configured operator monitor should check five-minute windows, comparing
rows-read/minute against an installation-specific baseline. A starting proposal
is a warning after three windows above twice the seven-day baseline, or a 503
rate above 1% with at least 20 requests; critical at 5% for two windows. Validate
thresholds against traffic before enabling them. Emit one deduplicated Activity FYI
per incident and one recovery update; reserve a critical decision in Decisions for an
action a person actually needs to take, with evidence and an owner.

Keep credentials and installation scheduling in the operator deployment. Monitor
failure or missing telemetry must be visible independently of the overloaded D1
path. Persist window/cooldown state, avoid per-tick duplicate cards, and configure
the destination through existing schedule/skill and Activity mechanisms rather than
hardcoding a tenant into product TypeScript.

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
organization if already known. `double1` through `double5` are statements,
D1 wall milliseconds, known rows read, known rows written and maximum concurrent
D1 calls. SQL, bind values and query shapes are never sent. Row counts have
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

For the refusal acceptance check, use a fixed, completed UTC hour and matching
Worker/ingress labels, with the same explicit start and end in Workers Logs:

```sql
SELECT
  toStartOfMinute(timestamp) AS minute,
  blob2 AS worker,
  blob1 AS label,
  SUM(_sample_interval) AS refused
FROM public_installation_dataset
WHERE timestamp >= toDateTime('2026-01-01 12:00:00')
  AND timestamp < toDateTime('2026-01-01 13:00:00')
  AND blob3 = 'refused'
GROUP BY minute, worker, label
ORDER BY minute, worker, label
```

The dates above are examples. The D1 owner or LEAD records all 60 minute
comparisons against distinct Workers Logs requests containing
`temporarily unavailable`, including zero-count minutes. Use bounded log
windows to avoid the 2,000-event query cap; record sampling and truncation.
Require a difference of at most 1% in every minute (both zero counts match;
a nonzero Analytics Engine count against zero log requests does not).
Keep nested jobs and separate service-binding hops distinct from HTTP ingress
requests when selecting the comparison population.

[Analytics Engine samples writes and queries](https://developers.cloudflare.com/analytics/analytics-engine/sampling/),
so weighted sums are estimates when `_sample_interval` exceeds one. One write
attempt per ledger does not guarantee exact stored counts or the 1% live result.
Report an inconclusive comparison when sampling or log limits prevent proof.

After the first complete day, query `SUM(_sample_interval)` over that fixed
24-hour window. Report the observed volume, its sampling limits, and a 30-day
projection (`daily points * 30`) against the 10,000,000-points/month allowance.
Keep actual installation usage and the live acceptance receipts on the Work
Item; source checks alone do not establish them.

## Peak overlapping core requests

Postgres sizing needs the peak number of requests holding a core-store scope
at once (Work cd3d0d1a, feeding b73f3375). Every Worker entrypoint runs its
work inside `withCoreStore`
(`packages/db/src/core-store/scope.ts`): fetch, scheduled, queue and email
handlers in `tedix-api`, `tedix-mcp` and `tedix-tedi-runtime`, plus Durable
Object and WorkerEntrypoint methods. A nested `withCoreStore` reuses the open
client instead of opening another, so one invocation holds at most one core
client. Invocation intervals are therefore already de-duplicated across
ingress and nested work: nested ledgers and nested scopes never add a second
interval. On Postgres each open scope is one `createCoreStore` client
connected to Hyperdrive, which lends it a database connection only while a
query or transaction runs. Peak interval overlap is therefore the number of
requests that may query at once: the conservative figure to size the
Hyperdrive origin limit against, not a count of database connections in use.

### Interval source

Use Workers invocation telemetry (the `cloudflare-workers` dataset behind
`cf o11y telemetry query`, the same access as `bun run logs`). All three
Workers set `observability.logs.invocation_logs` with
`head_sampling_rate: 1` and `logpush: true`
(`apps/api/wrangler.jsonc`, `apps/mcp/cloudflare.config.ts`,
`apps/tedi-runtime/wrangler.jsonc`), so every invocation is captured
unsampled at the head. Confirm the dataset's own sampling level during the
measurement window before quoting a peak; Workers Observability calculations
can apply adaptive sampling downstream.

Each invocation writes one event with `$metadata.type` `cf-worker-event`,
carrying one `timestamp` and `$workers.wallTimeMs`; the other events under
the same `$metadata.requestId` are its log lines. Which end of the invocation
that timestamp marks decides the interval, and it has not been checked
against this dataset. Cloudflare documents the trace event timestamp as the
time the event was received (Logpush `EventTimestampMs`) and wall time as
elapsed from the start of the invocation, so expect start-stamped. Confirm it
before the pull: take one invocation that ran for a second or more and logged
at least one line, and compare its `cf-worker-event` timestamp with the
timestamps of its log lines.

| The event timestamp is          | Convention    | Interval `[start, end)`               |
| ------------------------------- | ------------- | ------------------------------------- |
| at or before the first log line | start-stamped | `[timestamp, timestamp + wallTimeMs)` |
| at or after the last log line   | end-stamped   | `[timestamp - wallTimeMs, timestamp)` |

The wrong convention moves every interval by its own wall time, so the sweep
counts overlaps that did not happen and misses ones that did. Reading a start
timestamp as an end understates a pile-up: requests that began apart and
finished together when a database stall cleared are counted as if they had
finished apart. Record the invocation checked alongside the peak.

Events without `wallTimeMs` cannot form an interval; count them as
unmeasurable, not zero. `$workers.outcome` and `outcome` distinguish
completed invocations from terminated ones (`exceededCpu`, `exception`,
canceled). An invocation killed before its completion event emits no usable
interval; report it under dropped/terminated accounting, reconciled against
the D1_REQUESTS invocation count for the same window.

Scope the population to invocations that reach `withCoreStore`. On the API,
GET `/health` and `/release-manifest.json` return before the scope opens
(`apps/api/src/index.ts`) and must be excluded by request path. Service
-binding hops appear as separate invocations under their own service and
count separately; that is correct for connection sizing. DO and entrypoint
invocations log under the same service name.

### Computing the peak

Treat the measurement window as half-open, `[windowStart, windowEnd)`, and
each invocation interval as half-open too: `[start, end)` under the
convention confirmed above. An interval overlaps the window only when
`start < windowEnd` and `end > windowStart`. Events are selected on
`timestamp`, so the pull must reach one maximum-invocation wall time beyond
the window, on the side the convention sets:

- Start-stamped: an invocation that started before `windowStart` and is still
  running inside the window carries an earlier timestamp, so fetch
  `windowStart - maxWallTime < timestamp < windowEnd`. An event stamped at or
  after `windowEnd` starts as the window closes and can never overlap it.
- End-stamped: an invocation that started before `windowEnd` and ended after
  it carries a later timestamp, so fetch
  `windowStart < timestamp < windowEnd + maxWallTime`. An event stamped at or
  before `windowStart` finished before the window opened.

Establish `maxWallTime` from the observed `wallTimeMs` distribution in the
same dataset before the run. An invocation longer than that bound is missed
by the pull; report the bound used and count such invocations as censored
rather than zero. An event is written only when its invocation completes, so
under either convention run the pull at least `maxWallTime` after
`windowEnd`.

Clip each fetched interval to the window as
`[max(start, windowStart), min(end, windowEnd))` and drop clips that are
empty. Sweep-line over the clipped intervals; the peak counts only in-window
time. Endpoint ties follow the half-open rule: an interval ending exactly at
`windowStart` is excluded (its last covered instant precedes the window), an
interval starting exactly at `windowEnd` is excluded (it begins as the window
closes), and an interval ending exactly at `windowEnd` counts up to but not
including the boundary. When one interval ends at `t` and another starts at
`t`, the first stops counting and the second begins; neither double-counts
nor leaves a gap.

Worked example, window 12:00–13:00 UTC with `maxWallTime` 5 minutes:

| Invocation interval `[start, end)`    | Clipped to window | Counts?                                                          |
| ------------------------------------- | ----------------- | ---------------------------------------------------------------- |
| `[11:58, 12:02)`                      | `[12:00, 12:02)`  | yes — if start-stamped, 11:58 needs the reach before this window |
| `[12:59, 13:04)`                      | `[12:59, 13:00)`  | yes — if end-stamped, 13:04 needs the reach past this window     |
| `[13:00, 13:03)`                      | empty             | no — `start == windowEnd`                                        |
| `[11:55, 12:00)`                      | empty             | no — `end == windowStart`                                        |
| `[12:00, 13:00)`                      | unchanged         | yes, throughout                                                  |
| `[12:30, 12:30)`                      | empty             | no — zero duration                                               |
| `[12:10, 12:30)` and `[12:30, 12:45)` | both unchanged    | tie at 12:30: first stops, second starts                         |

The clipped set peaks at 2 concurrent intervals (12:00–12:02, 12:10–12:45,
12:59–13:00). An invocation still open when the pull runs is right-censored:
its true end is unknown, so exclude it from the sweep and report the count,
or extend the pull until every fetched invocation has a completion event.

Report the peak per service and combined across the three services, plus
the per-hour event counts used as coverage evidence.

Coverage check: the invocation population and the D1_REQUESTS ledger
population describe the same entrypoints. Compare hourly invocation event
counts per service against `SUM(_sample_interval)` of D1_REQUESTS points for
the same window; a shortfall is dropped or terminated invocations to account
for explicitly, not sampling. Quote `_sample_interval` evidence for the
telemetry dataset itself alongside the peak.

### Execution and pending evidence

Production telemetry access belongs to ops; agent sandboxes have no `cf`
login. LEAD/ops runs the pull for one full 24-hour UTC window covering EU
daytime, computes the sweep-line peak, and records the counts, sampling
evidence and peak on the Work Item. The measurement reads Workers Logs and
Logpush only and adds no D1 load. Until that window runs, the peak is
unverified; the configuration above is already deployed, so no release is
required for the measurement itself.

The 24-hour measurement still needs, in order: the timestamp convention
confirmed on one invocation; confirmation of the telemetry dataset's own
sampling level for the chosen window; the observed `wallTimeMs` distribution
used to set `maxWallTime`; the event pull over the range that convention
requires, with unmeasurable and terminated invocations accounted separately;
the clipped sweep-line peak per service and combined; and the hourly
invocation counts reconciled against the D1_REQUESTS `SUM(_sample_interval)`
coverage check above.
