---
summary: "apps/mcp scoped rules: per-request statelessness, config-driven database tools, the two scope gates, the @tedix/db exemption boundary, and cache discipline"
read_when:
  - Touching anything under apps/mcp/
  - Adding, gating, or renaming an MCP tool
  - Adding a module-level cache or a direct database call in this app
title: "apps/mcp agent guide"
---

# apps/mcp Agent Guide

Root rules live in `/AGENTS.md`. Start with `apps/mcp/README.md` and
`docs/public/mcp-app-platform.md`; the execution and scope boundaries are below.

**Package-name trap first:** this app is `@tedix/mcp`. The shared package at
`packages/mcp-shared` is published as `@tedix/mcp-shared` — importing `@tedix/mcp`
never gets you the shared auth/scopes/transport helpers.

## Stateless per request

A **new McpServer + transport is created per request** via `mountMcp()` from
`@tedix/mcp-shared/transport` (`src/index.ts` header, `src/mcp/server-factory.ts`).
Server instances are never cached — the MCP SDK enforces
one-transport-per-server via `isConnected()`. One Durable Object class
(`src/subscription-durable-object.ts`) owns subscription delivery state; separate
instances of it own daily tool-call counters and each organization's credit wallet
(`wallet:v1:<org>`, `src/billing-wallet.ts`). None retains an MCP server or
transport. Other state lives in the core database (Postgres, `CORE_STORE`) or the
module-level caches below, and tool
handler closures capture per-request `ServerContext` (fresh caller identity).

Code Mode defers discovery catalog construction until a `discover.*` call and
projects inline schemas only when needed. Connect always reads compact shards.
Shard-backed servers release full-schema L1 caches from earlier gateway calls
before copying their compact catalog and importing Code Mode. Durable snapshots
remain available to later gateway requests.
Calls and schema-bearing discovery pages fetch individual source definitions;
schema pages contain at most five tools. Connect serves readable current or
previous shards while missing indexes rebuild serially from schema-free database
projections. If none is readable, the request waits for one mount under the cold
catalog deadline and retries the read once. The remaining mounts rebuild after
the response. Program syntax never enables full catalog hydration.
Pure tool descriptors are reused by
`src/mcp/catalog-projection.ts`, keyed by the source row object from the current
app/aggregate snapshot plus namespace and skill-enriched description. A refreshed
snapshot replaces those row objects, so this adds no TTL or stale-data window.
Weak keys release old revisions; each row retains at most two descriptor variants.
Authorization, native eligibility and execution closures remain request-local.

## Tools are database rows, not files

Every app tool is a config-driven `app_tools` row executed by the universal
`ToolHandler` (`src/mcp/handler.ts` — seven transports: rpc/rest/external/mcp/
code/catalog/projection). The `catalog` transport runs `catalog/search` and
`catalog/describe` through the same authorized catalog projection with fresh
request context; it does not create a WorkerLoader. Only the code-built pair in
`src/mcp/native-catalog-tools.ts` uses it; stored catalog rows are ignored. Native RPC descriptors
remain subject to their endpoint scope checks. Native Home hook tools use the
`projection` transport with closed inputs and a request-owned reader; every source
read retains its own scope check. Stored tools receive no projection callback.
**No per-tool handler files.**
The few code-built platform tools under
`src/mcp/tools/` (widget authoring) are the deliberate exceptions,
not a pattern. `tool_id` names are verb-first snake_case (root rule "MCP Tool
Naming").

## Platform tools live in product-noun namespaces

A platform RPC tool's Code Mode namespace is its router root, merged into a
product noun by `PLATFORM_NAMESPACE_MERGES`
(`@tedix/api-contract/utils/platform-namespaces`): `tediEmail/…` and `tedis/…`
are both `tedis`, `orgUsage/…` is `organizations`. Add a router by naming its
noun there; never ship a singular/plural pair or a namespace of a few tools.
Authorization keeps reading the router root, so a merge never changes a scope
fallback, a gateway `toolScopes` key or the delegated-token Work fence.
When retiring a namespace, migrate stored skills and CLI callers to the exact
new callable and remove the old alias in the same change. `audit` and `rationale` stay
separate because stored skill manifests declare them.

Staff tools are the exception: a route with `mcp: { audience: "platform" }`
is `platform.<tool>` whatever its router, with no alias (`isPlatformAudienceTool`
in `@tedix/mcp-shared/auth/tool-namespaces`). Only the platform operator's own
gateway (`tedix-unified`) mounts them; every other gateway's admin app entry
is marked `tenantMount` and leaves them out, and callers without
`platform:admin` never load them. Authorization still reads the router root
or aggregate mount, so the move changes no required scope.

## Every tool states its class

A tool states a write class (`write_capability`: read, write, destructive)
and, unless it only reads, a risk tier (`meta["com.tedix/policy"]`).
`toolClassDeclarationGap` (`@tedix/api-contract/utils/tool-declared-class`)
refuses a new row without them; `bun scripts/lint-tool-class.ts` checks tools
built in code. A tier Tedix derives from the write class is a default. Only a
row whose owner stated both carries `declared: true`, and only then do the
standing-rule matcher and the Home write classifier trust the class over the
tool's name. `NEVER_AUTO_APPROVED_ACTIONS` in the same module is the one list
of actions that always ask. Never set `declared` from upstream metadata, an
HTTP method or a name.

## Every registered tool needs a scope decision

Scope enforcement lives in **two** gates, and a tool is guarded by exactly one
of them:

- **Request-level edge gate:** `enforceMcpAccess()`
  (`src/mcp-access.ts`) evaluates `resolvedApp.tools` before dispatch. Required
  scopes come from three config idioms: `mcpConfig.enforcePolicies` (Descope
  policy mode — `mcp:<tool_name>` via `toolToScope`), the explicit
  `mcpConfig.toolScopes` map, or per-tool `authRequired`
  (`extractRequiredScopes`, `src/mcp-tool-scopes.ts`).
- **Native dispatch gate:** Home tools and aggregated tools are merged into the tool set AFTER
  `enforceMcpAccess()` has run, so the request-level gate never sees them. They
  are gated by `enforceNativeToolScopeGate`
  (`src/mcp/tool-registration-policy.ts`), scoped to
  `meta.source === "homeSurface"`, `config._aggregateNamespace` and the
  built-in native catalog pair. The pair's `mcp:catalog.read` is defined in
  `src/mcp/native-catalog-tools.ts`; the edge gate applies the same scope when
  it runs.

The rule that follows: a tool registered after the edge gate runs is unguarded
unless it gets its own dispatch-time check. Never add one without deciding
which gate owns it.

## The @tedix/db exemption boundary

`apps/mcp` is listed in root `vite.config.ts` `excludeFiles` (the oxlint
deny-by-default layer), but the **enforced** boundary is
`scripts/db-access-exceptions.json` + `bun run lint:db-access`: the only
approved owners here are `src/mcp/generic-task-store.ts` (the `mcp_tasks` edge
ledger) and `src/workflows/generic-task-workflow-store.ts`. A new Drizzle
storage owner needs a reviewed manifest entry; operations within an existing
owner must stay within its documented responsibility, without call-count updates;
passing oxlint is not approval. Payments (`src/mcp/payments-*.ts`), the credit
wallet (`src/billing-wallet*.ts`), code-run admission, upstream health and the
organization tenant lookup (`src/lib/tenant-match.ts`) call existing
`@tedix/db/queries/*` functions with `coreDb(env)`. Everything else reads through
`apps/api` (service binding) or the caches below.

## upstreamMcpUrl must never point back into this zone

Proxying another `*.mcp.tedix.dev` app (or `mcp.tedix.dev`) through
`mcpConfig.upstreamMcpUrl` loops the request back into this same Worker. The
write-guard rejects it for every principal in `assertTenantMcpConfigAllowed`
(`apps/api/src/rpc/routers/apps-mcp-config-policy.ts`, its `UPSTREAM_SAME_ZONE` check). Use
stored tool rows or an `mcpConfig.aggregateApps` entry instead.

## Module-cache discipline

Caches are isolate-lifetime `Map`s with TTLs and in-flight dedupe maps
(`src/resolution-cache.ts`, `src/mcp/skill-cache.ts`, `src/aggregate-internal-tool-cache.ts`
`internalToolCache`, `src/aggregate-surface-cache.ts` `aggregateSurfaceCache`, `src/aggregate-discovery-shard-storage.ts`
`discoveryShardCache`).

- Keep completed values in isolate caches. Where duplicate loads would be
  expensive, callers may coalesce while the starting request lives. A join
  that workerd rejects because the owner ended must drop that exact pending
  entry and retry the read once. A request-owned cleanup timer cannot evict
  an abandoned entry after the request ends.

- A cache keyed by caller/token/client input must be **size-bounded** like the
  existing siblings: `userTediCache` (`src/mcp-request-tedis.ts`, 200),
  `aihM2mClientScopeCache` (`src/aih-m2m-client-cache.ts`, 100), `credentialTokenCache` (`src/mcp/credential-cache.ts`, 500), the x402
  facilitator cache `serverCache` (`src/mcp/x402-facilitator.ts`, 16),
  `runtimeMetaCache` (`src/mcp-request-runtime-meta-cache.ts`, 100 slug sets, fresh for
  30 s, then served for up to 5 min while one load refreshes it; a cold isolate reads
  the colo's Cache API copy first; concurrent loads coalesced, failures not kept). TTL-only maps are
  acceptable only when the key space is app/org-bounded. Vault credentials are
  fetched through the API on every tool call; only client-credentials bearers
  may be cached, bound to the current vault credential fingerprint.
- Tool-schema projection explicitly rolls the aggregate activation epoch and
  purges durable snapshots. Isolates refresh that global marker within five
  seconds; when the marker read is slow or fails, an isolate keeps its last
  confirmed marker for up to one minute. Ordinary database writes still have no
  automatic invalidation. Do not
  assume an arbitrary write is visible on the next request, cache longer, or
  add another cache layer on top.
- Source-app tool definitions have one durable tier of their own
  (`src/aggregate-tool-definitions-cache.ts`, Cache API, keyed by the same
  epoch + source + selection as `internalToolCache`), so snapshot
  revalidations and cold isolates do not reload every schema row from the database.
  An entry older than ten minutes is served while one background refresh runs, up
  to one hour. A traversal that needs fresh rows passes `cacheable: false` and bypasses it.
- An aggregate surface past its two-minute L1 TTL is still served by its
  isolate until ten minutes after its snapshot was built (the L2 hard TTL),
  while one background load per isolate refreshes it after the response. In-flight
  loads are not shared across requests, so concurrent callers of an expired
  key each parsed a snapshot and missed the pre-tool deadline (16 Dec 2026).
- A cold root answers its request first. Hashing, compressing and storing the
  snapshot (about 25 MB for a full root), and storing a live app resolution,
  wait for the response: before that they hold the isolate the call still needs.
- `search_native_tools` without a `namespace` reads the compact rows Code Mode
  and `get_native_tool_schema` use, and loads the schemas a result page asks
  for one at a time. It ranks names and descriptions, not parameter names; a
  search with a `namespace` keeps full rows and matches both.
- A direct aggregate call (`tedix__list_work_items`) on an organization gateway
  reads those compact rows too and loads the one definition it runs. If that
  definition is missing or changed, it falls back to the full snapshot.
  `home__*` composites run other loaded tools and keep full rows.
- After an activation epoch rolls, Connect asks for the remaining mounts'
  current shards together once the first is missing, then reads previous shards
  two at a time as before.

App resolution (`src/resolution.ts`) serves a held app without waiting on
apps/api when its epoch is confirmed. An isolate with no copy reads the marker
and the R2 snapshot together. A request with no confirmed epoch waits up to
250 ms for the marker before starting a live lookup, or up to one second while
there is a copy the marker could unlock. If the marker finishes while that
lookup is pending, a snapshot on the confirmed epoch can still serve the
request, and the lookup is aborted so it does not hold a cold API isolate the
request's grant check needs (three refusals on 25 Dec 2026). The unconfirmed
live lookup never updates the cache.
A copy past its one-minute TTL but under ten minutes old, on the
current epoch, is served while one shared live lookup replaces it. That lookup
waits for the foreground MCP response, including `tools/list`, then makes one
25-second attempt. Its 30-second wedge timer starts after that wait, so a slow
foreground turn cannot trip `step_budget.exceeded`. A purge rolls
the epoch and ends use of the old copy at once. Only a host with no usable copy
resolves live. A snapshot past ten minutes but under a day old, on the current
epoch, answers a request whose live lookup has run for one second; the lookup
keeps running and replaces it (`resolution.slow_lookup_fallback`). A live
refresh updates the isolate copy. It also renews the R2 snapshot once it reaches half of its ten-minute lifetime, even if the content
is unchanged. A conditional write lets one isolate replace the observed R2
version. On R2's same-key rate limit, retry once only if the version and epoch
are still current. Other write failures and exhausted retries log
`resolution.cache_write_failed`.

Skill notes on aggregated tool descriptions (`src/mcp/skill-cache.ts`) are
optional, so they never decide whether a call starts. Expired summaries up to an
hour old are served while one refresh runs after the response. A `tools/call`
with none waits at most one second, and the load fills the cache for the next
call. Don't await optional text without such a bound before the tool starts.

Org-visible skill discovery uses `src/mcp/skill-discovery-cache.ts`: one minute,
300 organizations, concurrent reads coalesced, keyed by the API client's exact
organization header. A request waits 2.5 s; the shared load runs for up to 15 s, so
a late page still fills the cache. An expired or superseded page may be returned for
up to ten minutes while its replacement loads. API skill writes update an org generation in the existing
R2 bucket; isolates check it every five seconds, refreshing in the background
halfway through. When that check is slow, an isolate keeps the generation it
confirmed within the last minute; a failed marker read drops it. If the marker write fails, the
local skill list is still evicted; other isolates fall back to the one-minute TTL.
Budgeted cache reads first yield once so a read requested
after long synchronous work gets its full budget; a budget line names the slow
`phase` (`isolate_busy` when the timer itself ran late). An aggregate L2 read
buffers its compressed body in the runtime, then decodes it; each finished
stage (match, body, decode) gets a fresh 2.5 s budget, up to 5 s in total, and
never past one second before the pre-tool deadline, which it leaves for the R2
fallback. A discovery shard read works the same way (buffered body, decoded in
the runtime, up to 5 s while it makes progress); a trip logs at warn and falls
back to the previous shard or a rebuild. Caller authorization and tool projections stay local to
the request. The full-content registration snapshot remains a separate cache.

Gateway grant verification, ordinary external-agent session checks and transport
policy reads use `src/lib/gateway-read-cache.ts`: ten seconds from request start,
500 entries per service binding, keyed by the full request inputs and authority
headers, with concurrent reads coalesced. Failed reads are not retained. A grant
answer is kept only while pending, or for five seconds when the API reports it
unavailable; allowed and denied grants are checked again on every request, so a
revoke ends access on the next one. Registration lookups coalesce only while pending; their existing
100-entry cache retains hits for ten seconds and misses for two seconds.
Explicit fresh-authority checks and federated workload validation bypass this
cache. Policy or membership changes can take up to ten seconds to reach ordinary
gateway reads; execution-time authorization and audit writes remain separate.

Above that, `src/external-agent-session-cache.ts` keeps the last successful
external-agent session check per isolate (500 entries, keyed by identity,
client record, scopes and requested extras), including `session:` bearers.
A request answers from it at once; an answer over five seconds old is checked
again after the response (`ctx.waitUntil`). A 4xx or mismatch from that check
drops it, so a revoked session or bearer is refused from the next request on
(up to five seconds plus one request later than before). A 5xx keeps it for up
to five minutes since the last success. An isolate with no answer of its own
first reads the colo's last successful check from the Cache API (SHA-256 of
the same key, 1 s read budget) under the same age and revalidation rules; a
refusal deletes that entry too. On 21 Dec a session already in use reached a
new API isolate 8.5 s after a new MCP isolate started its check. A check that outlives the 3 s budget
still finishes and fills the cache, so the agent's retry succeeds; on 17 Dec
the API took 2 to 4 s for this check from a cold isolate. Most of that wait
was a stale app snapshot's background `apps.getBySlugWithTools` refresh, started
by the same request, holding the cold API isolate's CPU for 1.5 to 2.8 s.

The native policy candidate (`src/mcp/tenant-native-candidate.ts`) reuses the
resolved mount for ten seconds (100 entries, nothing kept for a failed or
empty resolution) on a call's first lookup only. The first
lookup also reads the caller's authority without forcing a provider read (the
API's 30-second registration memory, as the request's own session check does);
a forced provider read took up to 3 s on every call. The
`revalidate` it returns before the tool runs resolves the mount and the
authority afresh and refuses the call if either changed.
For direct external-agent tool calls, the session-auth response carries the
organization's policy fence presence from the primary. The candidate and
fallback checks reuse that result for the same organization, avoiding a
separate API invocation. A missing result still requires the standalone check.

The human grant cache (`src/human-mcp-grant-cache.ts`) keeps up to 200 verified
selections per `GATEWAY_AUTH` binding. A call to a known read-only tool can use the
selection immediately while the gateway refreshes it with `waitUntil` after
five seconds. Refresh failures keep the last verified selection for up to five
minutes. A definitive grant denial or a 4xx from the check removes it. Writes and
tokens with platform administration scope wait for a live check. A cold check
can finish after the gateway's deadline so a verified result can serve the
client's next read. `apps/gateway-auth` runs the API's check, which can use a recent verified Postgres ledger snapshot
after a short wait, then still check the provider facts and finalize the exact
active grant. Its `mcp_grant_timing` event measures the ledger snapshot,
any broader multi-org fallback, and provider facts separately. On a timeout,
`tedix.mcp.error` includes `grantPath` with the reason the edge waited for a live
check.

## Slow tool calls

A `tools/call` that runs past three seconds logs `tool_call.slow` with its
trace id, `beforeToolMs` (gateway time before the callback began), `phaseMs`,
`stepMs` with `slowestStep` (omitted when no step took a whole millisecond),
`slowestPhase` (the longest of `phaseMs`), and `markMs` (request start to each gateway point:
`auth_*` stages, `auth_done`, `rate_limit_done`, `access_done`, `caller_ready`,
`catalog_prepared`, `catalog_hydrated`, `catalog_ready`; the largest gap between
two marks names the stage that waited). `phaseMs.identity` is the auth phase
(the log pipeline masks a field named `auth`). Name new gateway lookups with
`requestPhaseTimings(ctx).step(...)` or `timedStep`. The lookups that run
before a tool executes (native policy candidate, tenant policy fallback,
transport policy, sensitive-data latch, skill-call approval, skill-tool consent,
automatic-approval record) use
`boundedStep`: after three seconds the call is refused as unavailable before
any side effect, not left waiting.

A `tools/call` to `/mcp` also has a deadline over every gateway stage before its
tool starts, `PRE_TOOL_DEADLINE_MS` (4 s from request start,
`withPreToolDeadline`). Past it the caller gets a retryable 503
`gateway_pre_tool_deadline` and logs `tool_call.pre_tool_deadline` with flat
fields the Workers log view keeps: `beforeToolMs`, `markAt<Mark>Ms` per mark,
and `slowestStep`/`slowestStepMs`, the longest gap between marks. The gap is
named by the mark that ended it, or `after_<last mark>` if the stage was still
running at the deadline. The first mark measures setup after fetch entry.
The next marks bracket the body read and the app lookup during authentication.
Stages already running finish in `waitUntil` to warm caches. Reaching the
tool mount just before dispatch ends the deadline with `reachTool()`.
A call that must wait for a cold load of source-app tool definitions (no cached
copy to serve, as after an activation purge or deploy) extends that deadline to
`PRE_TOOL_COLD_CATALOG_DEADLINE_MS` (12 s); the apps/api read took 4 to 9 s on
16 Dec and refused every caller at 4 s. Every 5xx the edge returns logs
`tedix.mcp.error` with `reason` (the response's `X-Tedix-Failure-Reason`
header, else its JSON `error` code) and `serverHost`. An exception no route
handled answers 503 `gateway_unexpected_error` and logs
`router.unhandled_exception` with `throwSite` (innermost frames as
`function@file:line:col`, never the message) and the same `markAt<Mark>Ms`
and `slowestStep` fields, so `after_<last mark>` names the stage that threw.
`wrapToolCallTelemetry` refuses to run a tool for a call already refused, so a
retry never repeats it. Any new path that runs a `tools/call` without going
through that mount or wrapper must call `reachTool()` first. The
external-agent session check also has its own 3 s budget; one with no cached
answer, which must wait for apps/api, gets up to 10 s and extends the deadline
to `PRE_TOOL_LIVE_SESSION_DEADLINE_MS` (12 s), capped to the time left before it less
250 ms. If the deadline already refused the call (a slow app lookup), that check
does not start and logs no session failure; look for `tool_call.pre_tool_deadline`.
The session lookup retries a 503 once on a fresh API request only
if the first answer arrived within two seconds. A live session check still
unanswered after three seconds also sends one more API request outside the
coalesced read cache and uses whichever answers first, when the budget permits.
A human grant check for `tools/call` uses the remaining four-second budget
less 250 ms for the refusal. It never extends the deadline. A slow check
returns a retryable 503 `grant_check_timeout` without starting the tool.
A second request after three seconds needs at least two seconds left,
so it can run on longer checks such as `tools/list`, not on this path.
Both checks run away from the gateway's own instance (`src/gateway-checks.ts`).
Cloudflare runs a service binding on its caller's thread, and a named entrypoint
ignores Placement. A `gateway-auth` instance starting for a call therefore
stopped the gateway serving it: on 1 Jan 2027 a warm gateway that used 0.5 s of
CPU ran its timers 3.9 s late while the checker used 9.7 s (trace
`e22e3e12f354243839f37ad39f7dec70`). Starting the checker earlier only moved that
wait. Four Durable Objects named `gateway-checks:N`, in the `MCP_SUBSCRIPTIONS`
namespace, make the binding call instead. All gateway instances share them, so
they stay warm. A check still unanswered after one second also goes to another
object, and a failed one moves on at once; both log
`gateway_check.second_checker`. If no object can be reached, the gateway calls the
binding itself. Use `gatewayChecks(env)` for a sign-in check, never
`env.GATEWAY_AUTH`, and don't start other Workers early through a binding while a
call is waiting.
A grant check with no kept snapshot starts its provider reads alongside the
ledger read.

## Sensitive-data latch

`src/mcp/sensitive-data-latch.ts` records a sensitive read on the calling
run (`skill_runs` / `kernel_runtime_runs.sensitive_data_latch`, through
`mcpGovernance.latchRunSensitiveData`) and `requireDestructiveToolApproval`
reads it back. The gateway decides first whether the read is sensitive: a
tool declared `sensitive_data`, an untrusted read through `external` or `mcp`,
or a connected read whose connection is classified `restricted`
(`mcpGovernance.resolveConnectionSensitivity`, cached
per organization and provider). Only then does it write the latch, retrying
once and withholding the result if the write still fails. Any other read
never touches the latch API, so an API or database failure cannot withhold
it. While latched, a tool row declared `public_egress` is refused, and grant
or policy auto-approval is refused; both carry the plain-English reason.
Declare egress and sensitivity on the `app_tools` row, never by slug.

An owner or admin turns on **Allow fetch approvals** in Tedix OS under
**Organization**. It saves `metadata.sensitiveDataEgressApproval`, which agents
cannot change; the setting change and audit insert share one `db.batch()`.
For an active run, a plain credential-free external HTTPS GET can then create
an existing OS approval card showing the full URL. Approval binds the run,
latch time, configuration and exact arguments, consumes once, and leaves the
latch set. Redirects and automatic retries cannot expand that fetch. Turning
the setting off, ending the run or changing the latch invalidates pending
approvals. Other transports, credentials and request transforms stay blocked.

## Verification

Verify discovery changes with a scoped discovery request. For tool routing or
wire behavior, exercise the tool call with the relevant scope. Use the workspace
runner for Vitest cases. Bare `bun test` ignores Workers aliases.
