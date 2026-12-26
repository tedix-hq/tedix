---
summary: "Tedix multi-tenant MCP runtime: one shared Worker, D1-configured apps and tools, app tiers, protocol eras, aggregate resolution, and the tedi MCP server"
read_when:
  - Changing apps/mcp runtime behavior or per-app routing
  - Updating D1-backed MCP tool loading, app tiers, or aggregate resolution
  - Checking tedi MCP server scopes or upstream protocol handling
title: "MCP runtime"
---

# MCP Runtime

`apps/mcp` is one stateless, multi-tenant MCP edge. Every app (platform base
apps, tenant proxies, customer apps, aggregators) is a set of D1 rows served by
the same Worker; adding an app is a D1 mutation, not a deploy. Statelessness,
the two scope gates, the `@tedix/db` boundary, and cache discipline are in
`apps/mcp/AGENTS.md`; the module map is `apps/mcp/README.md`.

## Invariants

- **One shared Worker.** No per-app Workers, no dispatch namespace, no Worker
  Loader runtime per tenant. Custom UI is `apps/mcp-ui` driven by
  `app_tools.config.layoutSpec`, never a per-app bundle.
- **Thin edge.** App/tool CRUD and source-of-truth reads go through `apps/api`
  oRPC. Direct D1 is limited to edge enforcement (tenant resolution, the
  `mcp_tasks` ledger, inline x402 payment gating).
- **The platform's own apps use the customer code path and schema.**
- **Full-app upstream proxying is disabled.** The `mcp` transport forwards only
  a forked tool row; `upstreamMcpUrl` with no tool rows is rejected.

## Protocol

Baseline: MCP SDK v2 and the `2026-07-28` revision, with the SDK's supported
2025-era initialization and stateless response codec retained for older hosts
and authentication fallback. Headerless `initialize` reaches that compatibility
path; explicit unsupported version headers return `-32022`. Modern requests
still require `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, and the required
`_meta` keys (`-32020` header/`_meta` mismatch, `-32021` missing client extension).
The compact fast path serves modern requests only.
Non-obvious choices:

- First-party oRPC non-object results use a `{ data: value }` envelope in both
  `outputSchema` and `structuredContent`.
- List/read/discover results carry `ttlMs: 60000`, `cacheScope: "private"`:
  private cache hints, not ETags.
- Resource misses return JSON-RPC `-32602`, never empty contents.
- `resultType: "task"` goes only to callers advertising the Tasks extension;
  generic async tools use the `mcp_tasks` table plus a workflow.
- On `-32020`, clients refresh `tools/list` and retry the un-executed call once.
- `subscriptions/listen` is the stateful protocol path:
  `McpSubscriptionDurableObject` (`apps/mcp/src/subscriptions.ts`) streams
  task and list-change notifications over SSE.
- Elicitation is form mode only; autonomous tedis cannot satisfy URL mode's
  human-consent requirements.

### Daily tool counts

`tool-call-counts.ts` counts protocol tool attempts at registration and Code
Mode inner attempts at dispatch, including failures. These paths do not overlap.
Names are the gateway's `toolId` (including aggregate prefixes); aliases remain
separate until an inventory review reconciles them. Counts contain no arguments,
results, caller identities or signed records.

Each UTC day uses a separate SQLite-backed Durable Object named
`tool-call-counts:v1:YYYY-MM-DD` in the existing `MCP_SUBSCRIPTIONS` namespace.
These instances share a class with subscriptions but have separate storage and
never open streams. Synchronous KV increments update one integer per tool name;
neither `DB` nor `LOGS_DB` is accessed. At 900 distinct names per day, 30 days
needs at most 27,000 counters. Counters are retained without automatic deletion.
Distinct provider tools and aliases can increase that estimate.

From a trusted service binding, POST `{"day":"YYYY-MM-DD"}` to
`/__internal/tool-counts`. The response includes sorted `rows` with `toolName`
and `calls`, `counterCount`, and `databaseBytes` from SQLite's `databaseSize`
(allocated storage for that day's object, including SQLite overhead).
Public requests are refused. The Lead can also fetch `/tool-counts/report`
directly through the named Durable Object binding. Reports do not add counters.

After deployment, record its UTC start, check known tool calls against the
report, and monitor `mcp.tool_counts.failed` logs. Counting runs in `waitUntil`
and fails open so an observation failure does not cause provider actions to be
retried. Any failed increments or outage invalidate a zero-use conclusion for
that window. Export a full UTC day after deployment, then 30 complete UTC days;
join observed names to the tool inventory to include tools with zero calls.
An empty report alone does not prove a tool is unused. Keep approval,
acceptance, budget and change-ledger tools regardless of usage.

Lanes read a completed window with the production reports `gateway_tool_calls`
(calls per name and day, compared with Analytics Engine) and
`stored_tool_references` (names used in saved skills, apps and catalog rows).
Join old names too: a renamed tool keeps its earlier calls under the earlier
name. Calls a tedi makes inside its own runtime are not counted here, so zero
gateway calls says nothing about tedi catalog tools. To remove a tool, set
`hidden: true, retired: true` in its contract's `mcp` block: the next schema
sync deletes the stored row, and the HTTP route and its scope stay.

### Dual-era upstream proxy

External upstreams are called through the SDK v2 `Client`
(`apps/mcp/src/mcp/upstream-mcp-client.ts`) with `versionNegotiation: 'auto'`:
`server/discover` first, then the 2025 `initialize` handshake. A 5xx or dropped
probe is retried once as a legacy handshake; a 401/403 stays an auth failure.
The era verdict is remembered per endpoint (10 minutes, 100 entries, evicted on
failure), so a warm modern call is one request and a warm legacy call is three.
`tools/call` is never re-sent by the SDK; the `-32020` retry and
`input_required` rounds stay explicit because the upstream executed nothing.

apps/api's calls to Tedix's own MCP surfaces use the same client pinned to
`2026-07-28` (`apps/api/src/lib/first-party-mcp.ts`). The two raw relays that
must pass `resultType: "task"` and `tasks/*` answers through untouched (the OS
widget proxy and the skill-runtime bridge) use `bindModernMcpRequest()`
(`packages/mcp-shared/src/protocol.ts`), because the SDK client rewrites those
results.

## Request Path

- **Hostname.** `{app}.mcp.tedix.dev` → slug; a custom domain →
  `apps.getByDomain`. Header precedence is `X-Original-Host`,
  `X-Forwarded-Host`, `X-Tedix-Host`, `Host`. In development an explicit
  `X-Tedix-Host` wins, because the Vite dev server sets `X-Forwarded-Host` on
  every request (`resolveRequestHostname` in `apps/mcp/src/hostname.ts`).
- **API deadline.** Each attempt to `apps/api` has a deadline
  (`UPSTREAM_ATTEMPT_TIMEOUT_MS`, `apps/mcp/src/upstream.ts`) and at most one
  retry; a final timeout returns a retryable 503 and evicts the in-flight entry
  so one stuck call cannot pin every later request for that app.
- **App cache.** `getAppContext` (`apps/mcp/src/mcp/server-factory.ts`) caches
  per isolate for 60 s. A raw SQL change to `apps.metadata` skips invalidation;
  change config through `apps.update_app` so it is validated and normalized.
- **Auth failures.** Missing scopes return `403 insufficient_scope`; no auth on
  a `hybrid` app returns 401 with `WWW-Authenticate` so the client can start
  OAuth. See [Auth](../platform/auth.md).

## App Tiers

| Tier                 | Tools                                                                      | Purpose                                                    |
| -------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Platform base app    | Own D1 `app_tools` rows                                                    | Canonical tool definitions; schema sync targets these rows |
| Tenant/project proxy | Zero rows; points at a base app via `source_app_id` and/or `aggregateApps` | Per-org credential routing plus visibility/policy overlay  |
| Custom app           | Own D1 rows                                                                | Branded customer apps, optionally with bespoke widgets     |
| Aggregator           | `aggregateApps` / `aggregateTedis`, `codeMode: true`                       | Org-wide bundle collapsed into one `code` tool             |

Copied base rows on a proxy are drift: delete them. Easy-to-confuse
`mcpConfig` fields:

- `connectionProviderId` / `connectionScope(s)`: credential overlay. On a base
  app it is the default for its own tools; on a proxy it overrides the
  aggregated base tools without copying them. A host's connection settings are
  applied to its aggregate entries before resolution
  (`applyHostConnectionDefaultsToAggregateEntries`, `apps/mcp/src/index.ts`),
  so a proxy never serves the base app's credential. A `connectionScope`
  without a provider id applies only to the host's own tools.
- `aggregateApps[].slug`: another app, resolved recursively over D1 rows.
  Explicit `toolIds` / `endpointPrefixes` stay restrictions at every level, and
  a parent `readOnly` applies to all descendants.
- `aggregateTedis[].slug`: a tedi in the same org under a Code Mode namespace.
  It is a curated bridge (`apps/mcp/src/mcp/aggregate-tedis.ts`), not live
  discovery; keep its schemas in sync with the projected contracts.

The platform operator bundle prepends the admin app. Admin tools are real D1
rows projected by tool-schema sync; `platform-operator-tools.ts` only defines
the allowlist, ids, annotations, and widget overlays.

Agents with platform access can propose and list earned delegation decisions.
An independent owner or admin approves or rejects the proposal in Tedix OS.
The full platform tool sync removes any previously published decision tool.

`apps.provision` registers a Descope AIH MCP server only with
`registerDescopeAih: true`: use it for endpoints clients connect to directly
(aggregators, the admin app), not for base apps and proxies. New organizations
get their gateway from `ensureOrganizationUnifiedGateway()`
(`apps/api/src/lib/organization-mcp-gateway.ts`) before they become launchable.

Proxies resolve credentials from the caller's tenant (`dct`) plus the overlay.
The MCP-to-API credential hop forwards tool id, verified actor, and scopes and
requires `connections.execute`; service-binding trust alone never releases a
provider credential.

## Tool Call Timings

Normal `tools/call` results carry `_meta["com.tedix/timings"]` with `unit: "ms"`,
`auth`, `policy`, `catalogResolution`, `handler`, `persistence`, and `total`.
Durations are request-local wall times. Unobserved phases are `null`.
The approved-write receipt retains them as `kernelWriteSettleTimings.gateway`.
Handler time includes upstream storage; persistence measures gateway payment
settlement. Detached `waitUntil` work is excluded. Routing and result shaping
can account for the difference between the phase sum and total.

Native output creates also retain API service-binding diagnostics under `api`:
`output-workspace`, `output-envelope`, `output-storage`, and `output-editor`.
These subdivide handler time; do not add them to the top-level phase sum.
They measure workspace authorization, source-envelope resolution, output
persistence (including body storage and feed publication), and editor attachment.
Only these numeric `Server-Timing` entries from the trusted binding are copied;
HTTPS fallback and caller headers cannot supply them.

`tools/list` replies include `_meta["com.tedix/catalogVersion"]`, a hash of the
complete sorted tool descriptors this caller sees on the wire (after Apps,
protocol-version and credential-mode visibility are applied, before
pagination), configuration, caller scopes, and deployment. Every page of one
stable view carries the same version. A
first-page request may echo that key in its `_meta`. A matching version returns
an empty `tools` array and `_meta["com.tedix/catalogUnchanged"]: true`, without
a continuation cursor. Ordinary clients still receive the paginated catalog.

The approved-write executor retains at most 200 complete catalogs per service
binding, separated by endpoint, host, organization, and acting user. Every reuse
requires a live version match. Unversioned replies are never cached, changed
versions reload all pages, and a version change during pagination aborts the
write. Tool policy and approval receipts are still checked at dispatch.

## Tool Execution

`ToolHandler` (`apps/mcp/src/mcp/handler.ts`) executes every row by
`config.transport`: `rpc`, `rest`, `external`, `mcp`, `code`, `catalog`.
`input_schema` must be a full root-object JSON Schema, not a property map.

- **Output shaping** (`buildStructuredContent`): `responseMap`,
  `responseTransforms`, `arrayLimits`, `stripFields`, `staticOutput`;
  `modelSummaryTemplate` renders model-visible text while hosts keep the full
  `structuredContent`. Success text over 4,000 characters is truncated with a
  pagination hint; errors and `structuredContent` never are.
- **Timeouts.** Internal calls default to 15 s (`DEFAULT_INTERNAL_TIMEOUT_MS`);
  `INTERNAL_TIMEOUT_FLOORS_MS` raises known slow endpoints. The public edge
  caps a request near 100 s, so longer work must return an MCP task.
- **Identity headers** on the `API_SERVICE` binding: `X-Tedix-Tedi-Id` (hint),
  `X-Tedix-Tedi-Scopes` (a grant: `platform:admin` makes the tedi a platform
  principal), `X-Tedix-Mcp-Tool-Id` (authorizes that one tool for a scoped
  tedi), `X-Tedix-Acting-User` (hint). Public ingress strips every internal
  trust header (`INTERNAL_TRUST_HEADERS`, `packages/worker-kit/src/request-auth.ts`);
  binding trust comes from the named `InternalEntrypoint`, never Host or IP.
- **Risk policy.** `app_tools.meta["com.tedix/policy"]` pairs `riskTier` with
  `blastRadius`: `read`/`none` (no budget), `bounded_write` (30/min per org,
  actor, app, tool), `high_impact_write` and `external_side_effect` (5/min plus
  an approval gate). Contract validation rejects other pairs; missing policy is
  `unclassified`, never rewritten to `read`. A rate-limit denial records
  `tool_rate_limited` and runs no handler.
- **Approver edits.** A Home write approval lists the tool inputs the approver
  may change before approving: the policy's `approvalEditableFields`, or every
  top-level scalar input not pinned by tenant defaults when it is absent (an
  empty list turns edits off). `tediApprovals.resolve` with `edits` checks each
  value against that property's input schema, rewrites the stored `args` in
  the same pending-to-approved update, and records the changes on the payload
  (`approverEdits`) and in the `approval.approved` audit event.
- `destructiveHint: true` also triggers server-side elicitation where the
  client supports it.
- **Gate decisions in audit.** Every gate audit row carries the same three
  metadata fields (`apps/mcp/src/mcp/gate-decision.ts`): `gate`
  (`edge_access`, `tool_scope`, `risk_rate_limit`, `annotation_assertion`,
  `destructive_approval`), `gateDecision` (`allow`/`deny`) and a machine
  `gateReason`, next to the gate's own detail fields. A Code Mode inner call
  stopped by the rate limit surfaces in the execution's row, not a row of its
  own.

## Aggregate Resolution

Aggregators bundle dozens of apps, so resolution degrades rather than hangs
(`apps/mcp/src/index.ts`):

- Entries are prefetched in chunks of 20 via `apps.getBySlugsWithTools`.
  Each invocation runs one batch at a time; late arrivals from nested aggregates
  are grouped into the next batch. Results are positional, so `app: null` stays
  distinct from `tools: []`. On failure, missing sources fall back to direct
  resolution, and concurrent callers for the same source share its in-flight
  load. `aggregate.prefetch_failed` records the reason and affected app count.
- Each source app's raw tool definitions are also kept per colo in the Cache
  API (`aggregate-tool-definitions-cache.ts`), keyed like the per-isolate
  `internalToolCache` (activation epoch, source, selection). Snapshot
  revalidations and cold isolates read them there instead of reloading every
  enabled `app_tools` row with its schemas from D1; a stale entry (older than
  10 min) is served while one background refresh runs, up to a 1 h ceiling.
  Not-found apps and fresh policy traversals (`cacheable: false`) never use it.
- Snapshot-backed roots try an R2 fallback after the aggregate join deadline.
  Nested joins wait for their budgeted load instead of parsing another large
  snapshot beside the live build. The rebuild keeps running and fills the
  caches. Wedged shared promises are evicted after budgets sized above the sum
  of inner budgets.
- A surface with failed entries is `degraded` and never cached (cache tiers:
  [Code Mode](codemode.md#aggregate-cache)).
- Cache keys include the snapshot format revision, not the Worker version, so
  deploys reuse compatible snapshots. Bump `AGGREGATE_SNAPSHOT_FORMAT` when
  aggregation changes the meaning or shape of a stored surface. Tool-schema
  sync rolls a global activation epoch before purging snapshots, so changed D1
  contracts still invalidate every tier. The epoch lives in R2; when
  `MCP_AGGREGATE_EPOCH_KV_ID` names a KV Instant namespace (private beta,
  `mode: "instant"`), requests prefer that pointer and fall back to R2.
  Invalidation writes R2 first; if the Instant write and the cleanup of the old
  pointer both fail, the purge reports failure rather than claiming the new
  generation is active. Leave the variable unset without beta access.

### Publishing migrated tool metadata

A Worker deploy does not invalidate compatible durable snapshots. A migration
that changes `app_tools.write_capability` or `app_tools.meta` needs publication
even when every stored contract hash still matches.

For a populated installation, the ordinary production migration command first
checks that the active `ToolSchemaSyncWorkflow` supports publication-only
requests. It then applies approved migrations, verifies the ledger, and invokes
that path immediately, before optimizer maintenance, drift checks or Worker
upload. There is no publication flag. Install this workflow implementation in
a release with no pending migrations before the first upgrade that relies on it.
An older workflow receives a dry-run payload and cannot rewrite schemas; its
missing publication acknowledgment stops the upgrade before SQL is applied.
When the production API serves from Postgres, the command skips this step: it
verifies `core_copy_migrations`, which never shares a revision with the D1
ledger, and a D1 migration changes no schema the gateway serves.

The publisher resolves the existing workflow from the explicit production API
config and requires its DB binding to match the migration config. It verifies
the exact native migration revision and activation epoch. Workflow calls have
bounded deadlines; a failed acknowledgment stops the release. Timing is checked
against the earliest newly applied migration, rather than the end of an upload.
A late activation still repairs the cache, but fails the timing check.

The normal post-upload full projection remains the reconciliation backstop.
The API needs `R2_BUCKET` and its trusted `MCP_SERVICE` binding. Wait for workflow
completion; a queued instance is not proof. The publication-only path does not
load contracts, project schemas or snapshot every organization's catalog.

A successful full projection compares the latest migration ledger
entry for the store the API serves from with an R2 publication receipt. A new migration revision activates
the gateway even when the incremental plan has zero batches. An unchanged,
already published revision does not purge caches again, including across API
releases. The receipt records the deployed SHA for attribution. Scoped runs and
previews cannot consume that receipt; projection failures cannot publish it. Any changed
projection still publishes, even when the release already has a receipt.

Publication uses the existing internal service-binding route. It requires both
a successful HTTP response and an acknowledged activation epoch before storing
the receipt or notifying subscribers. Failures retry as workflow steps. The
gateway reads the epoch on aggregate requests, fencing every snapshot and
source-definition cache, including on R2-only installations. Do not write the
marker by hand or expose the purge route publicly.

Release operators must measure migration completion to fresh discovery at the
actual gateway and check the migrated write class, risk tier and blast radius.
The release workflow must publish and demonstrate those values within one
minute to establish that bound. Source tests, deployment health, a D1 readback,
and publication receipts alone do not establish it. A migration applied outside
that release workflow has no automatic publication trigger.

## Tedi MCP Server

Every tedi exposes `{slug}.tedi.tedix.dev/mcp` on the same transport. Tools are
registered in `apps/tedi-runtime/src/platform-tools.ts` (conversation tools,
`run_tedi_turn`, peer messaging, workspace/repo, workstation, artifacts,
`cron`, approvals). Scopes follow `tedi:<category>.<action>`.

- Transcript reads come from `tedi_runtime_events`, not runtime-local buffers.
  `run_tedi_turn` is idempotent on `client_request_id`. A member can pass
  `time_limit_minutes` (10 to 60) for a long task they wait for.
- With `LOADER`, all tools collapse into one `code` tool under `codemode`;
  without it, or if discovery fails, they register individually.
- Memory, Work Item, email, browser, and provider tools are not static edge
  tools; they reach a tedi through assigned apps and Code Mode.
- As a client, a tedi sees only apps assigned to it (FGA). Connections use
  `packages/mcp-client-core/src/client-manager.ts`; readiness needs only
  `tools/list`. Cancellation stops the local request; it does not prove the
  upstream rolled back.

## Telemetry

- Inbound tool metrics go to Analytics Engine (`session_init`, `tool_call`,
  `prompt_get`, `code_exec`, `resource_read`); Code Mode
  runs share an `executionId` between `code_exec` and inner `tool_call`s.
- `tool_call`, `prompt_get`, and `code_exec` also write D1 `audit_events` via
  `emitMcpAuditEvent()`, including risk tier, blast radius, and denial reason.
- A tedi's outbound calls are `tool.*` events in `tedi_runtime_events`
  (`packages/mcp-client-core/src/runtime.ts`,
  `apps/tedi-runtime/src/native-tool-ledger.ts`).

MCP is a tool, auth, and resource edge. Chat state belongs to the
[cognitive runtime](../cognition/runtime.md).
