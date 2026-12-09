# @tedix/tedi-runtime

The Agent runtime — the default tedi body. Every tedi is served here.

## Isolated workflow evaluations

An owner/admin certification run can request a tool-free evaluation with auditable
model input. The canonical workflow run must carry a Work Item, a live Attempt,
a pinned skill revision and source hash.

Before admission, read `artifact_read_file` with `path: "AGENTS.md"` and
`evaluationInstructions: true`. This explicit mode reads the same effective
organization instructions as evaluation admission, including the runtime's
migration fallback. Review the complete returned text, require `truncated: false`,
and pin its `sha256`. Other paths are refused in this mode. Ordinary file reads
keep their existing repository semantics.

Use these run parameters:

```json
{
	"evaluationAdmission": {
		"policy": "isolated-evaluation-v1",
		"reviewedAgentsSha256": "<SHA-256 of the reviewed AGENTS.md bytes>",
		"skillRevision": 1,
		"workAttemptId": "<owned Attempt UUID>",
		"workExternalSessionKey": "<existing external session key, if applicable>"
	}
}
```

Within that workflow, call `run_tedi_turn` with `evaluation` containing the same
`policy` and `reviewedAgentsSha256`. The service-authenticated workflow identity
is checked against its canonical run; a conversation prefix grants no evaluation
authority. Missing or changed organization instructions reject admission. Review
AGENTS.md for case labels and other held-out information before supplying its hash.
The runtime preserves that exact reviewed block and the platform safety prompt,
excludes other identity files and learned context, and uses a fresh tool-free Pi
facet with compaction disabled. Evaluation uses the tedi's chat model policy.

Follow the returned `session_key`, which the runtime derives from the child run.
Before each model call, an immutable private `evaluation-context.json` artifact
records the final SDK prompt, empty tools, component hashes, workflow pins and
provider-attempt identity. An evidence-write failure prevents the model call.
Read the artifact named by its `context.injected` event through the existing
authorized `artifact_read_file` path, verify its digest, and compare its actual
input with the intended blinded case. The matching provider receipt is recorded
after dispatch. A queued turn or a prepared context record alone does not prove
that the model ran or that the supplied case was blind.

## Tool-free workflow chat turns

Ordinary workflow callers can pass `executionRestriction: { tools: "none", learning: "disabled" }` to `run_tedi_turn`. Both fields are required. This keeps the normal chat model, generation settings and persona while removing provider tools and the executable tool registry. It disables automatic turn learning and compaction, preserves skill selection and semantic recall without persisting cache or access-metric updates; conversation, audit and billing records remain. Organization, Work, budget and approval checks still apply.

The immutable dispatch binds the restriction to the child run, including redelivery and registry restoration. Before each provider call, a durable receipt records the actual empty SDK tool list, empty facet registry and `toolChoice: none`; failure to record it prevents dispatch. The model-step event carries the applied restriction and provider-attempt ID. A queued request alone does not prove execution. This option does not isolate learned context; use the separate evaluation contract when input isolation is required.

## Overview

`tedix-tedi-runtime` is a Cloudflare Worker that hosts `AgentTediDO`, a
Cloudflare Agent Durable Object (DO) with native Pi cognition holding a tedi's canonical cognitive
loop: chat turns, MCP tool serving, email, scheduling, voice, and durable
workflows. `apps/tedi` (the public edge/control Worker) resolves a tedi from
D1 and forwards its traffic here via the `TEDI_RUNTIME_SERVICE` binding; this
Worker can also resolve `{slug}.tedi.{tedix.dev|tedix.tech}`
hostnames directly (`resolveSlugFromHost` in `src/slug-routing.ts`) and independently
authenticates every request at its own edge before it reaches the DO. The public
[worker model](../../docs/public/workers-and-governance.md) describes the
identity/runtime separation; `apps/tedi/README.md` describes this repository's
edge/runtime/workstation split.

The daily-log flush runs every five minutes while entries, an unresolved push,
or image cleanup remain. It cancels its timer after draining and wakes again
when a turn queues new entries. Unresolved maintenance effects keep their retry
schedule. Workspace app trace delivery retries pending writes after one minute;
trace tokens without pending writes schedule only their expiration cleanup.

### Entry points (`src/index.ts`)

- `email()` — Cloudflare Email Routing inbound handler. `email-ingress.ts`
  archives MIME in `TEDI_STORAGE`, persists the mailbox through `API_SERVICE`,
  then dispatches eligible primary addresses to `AgentTediDO`.
- `/health`, `/` — static liveness.
- `/mcp` — MCP tool serving. Auth: Tedi V2 JWT, Descope user JWT, or
  `sk_` API key (`X-API-Key`), enforced by `createMcpAuthMiddleware`
  (`@tedix/mcp-shared/auth`) plus an org-match guard against the tedi's
  Descope tenant.
- `/acp` — WebSocket upgrade for the Agent Control Protocol session, same
  auth surface as `/mcp` but validated at the upgrade.
- `/voice/call`, `/voice/input`, `/voice/provider-health` — live browser
  voice (Deepgram STT/TTS via Workers AI), gated by the `AI` binding; upgrades to the sibling `VoiceCallDO` /
  `VoiceInputDO` Durable Objects, which hold no canonical state and consult
  the tedi's `AgentTediDO` loop over RPC for turn logic.
- `/hooks/chat-stream`, `/hooks/inject`, `/hooks/cancel-turn`,
  `/hooks/mesh-inject` — service-
  binding-only endpoints for native SSE chat streaming,
  operator/system message injection, workflow cancellation, cross-tedi mesh
  sends.
  The skill-runtime benchmark adapter calls `/hooks/chat-stream`; route
  availability alone does not establish a consumer for every hook.
- `/chat/capn` — embedded conversation capability. Its adapter consumes the
  private native stream and sends browser callbacks. Tedix OS Home chat uses
  the API kernel through the OS Cap'n Web session root.
- `/webhooks/telegram` — public Chat SDK Telegram webhook; authenticity is
  checked inside the DO (`TELEGRAM_WEBHOOK_SECRET`), not at the Worker edge.
- `/__admin/*` — maintainer workflow control surface, gated inside the DO by
  a shared-secret header.
- `/__internal/legacy-census` — fleet-scoped, service-binding-only read of one
  page of `AgentTediDO` object ids. It reports how many objects still hold
  state that only legacy code reads: un-imported Think history in a Pi facet,
  `cf_think_scheduled_tasks` rows, maintenance records with
  `legacyCancelled=false`, `_runDeclaredScheduledTask` schedule rows, and parent
  history a first facet turn would still hydrate. Each object is read through a
  synchronous `legacyCensus()` RPC that starts no lifecycle, and facets are
  opened with the storage-only `LegacyCensusFacet`. Waking a cold object still
  runs its class constructor. Operators run
  `bun scripts/ops/tedi-legacy-census.ts --namespace <id>`, which pages the
  Cloudflare object list and calls the platform-admin
  `tedis.inspectRuntimeLegacyCensus` procedure; the output is aggregate counts.
- `/.well-known/oauth-protected-resource` — RFC 9728 discovery, served at the
  Worker edge so it works without a tedi-specific auth gate.

### Durable Objects and Workflows

- `AgentTediDO` (binding `TEDI_AGENT`) — the canonical tedi loop: `do.ts`
  orchestrates chat turns, MCP mounting, brain/rationale/artifact bridges,
  skill guidance, repo commit/load, adaptive learning, and more (see the
  many single-purpose modules under `src/`, e.g. `chat-turn-workflow.ts`,
  `ledger-mirror.ts`, `repo-commit-drain.ts`, `voice-recap.ts`).
- `ConversationFacet`, `JudgeSessionFacet`, and `SynthesisSessionFacet` —
  colocated native Pi sub-agent facets resolved through `ctx.exports`.
  `ConversationFacet` owns ordinary tool-capable conversations,
  `JudgeSessionFacet` is structurally blind/tool-free for verification, and
  `SynthesisSessionFacet` is a fresh tool-free facet per `workflow:synth:*`
  run. The synthesis path retains persona, chat-model policy, admission, usage,
  and ledger settlement while skipping general tool construction, MCP
  instructions, prior history, cognitive addenda, and memory effects.
- `VoiceCallDO` / `VoiceInputDO` — live voice call and dictation-only
  sessions, keyed `${slug}:${conversationKey}` / `${slug}:input`.
- `ChatTurnWorkflow` (binding `CHAT_TURN_WORKFLOW`) — Cloudflare Workflow that
  runs a chat turn durably (`step.do` checkpoints), so a turn survives DO
  eviction or a mid-turn redeploy instead of being lost with an in-memory
  DO alarm.

### Bindings

- D1 `DB` — tedi/organization rows, ledger, skill/rationale tables.
- R2 `TEDI_STORAGE` and `ARTIFACTS` — tedi file storage and the Artifacts
  repo (SOUL/IDENTITY/USER docs, generated files).
- `worker_loaders.LOADER` — Dynamic Worker Loader for durable Code Mode and
  Cloudflare Computer's `WorkerShellBackend`. Computer mints a fresh just-bash
  isolate that reaches the authoritative workspace through a scoped
  `WorkspaceServiceProxy` capability.
- `ai` (`AI`, remote) — Workers AI, used for voice STT/TTS and explicitly selected
  Workers AI models.
- `browser` (`BROWSER`, remote) — Browser Rendering, for the `browser.*` MCP
  tool namespace.
- `send_email` (`EMAIL`) — outbound email via Cloudflare Email Routing.
- Service bindings to `apps/api`, `apps/mcp`, and others as needed by
  individual routes.
- Required secrets: `SECRETS_MASTER_KEY`, `DESCOPE_PROJECT_ID`,
  `DESCOPE_BASE_URL`, `AZURE_OPENAI_RESOURCE`,
  `EMAIL_SECRET`, `CF_WORKERS_AI_TOKEN`, `CF_AI_GATEWAY_TOKEN`.

Deployed with `workers_dev: false` and `logpush: true`; Workers Trace Events
ship to R2 as operational records. See
[workers and governance](../../docs/public/workers-and-governance.md).

### Computer workspace and execution

`AgentTediDO.workspaceVfs` reaches a Cloudflare Computer `Workspace` in the
separate `TediComputerWorkspaceDO` through its scoped RPC capability. It registers the `isolate` Worker backend (an internal label for the Agent
runtime's Computer backend, not a second runtime) and
serves Computer's native `read`, `ls`, `find`, `grep`, `write`, `edit`,
`delete`, and `exec` tools on
every tool-capable turn. Pi receives only the exact parent-proxied tool
descriptors; judge and synthesis facets expose no tools.

Text reads are line-numbered and bounded to 1,000 lines / 64 KiB per call;
pagination preserves the continuation point, and supported images or PDFs can
flow through Computer's model-output adapter. The Worker backend receives only a loopback Workspace stub for the current
`TEDI_AGENT` Durable Object. It has no public network and no Durable Object
namespace. Native processes, installs, builds, tests, and dev servers still
route through a governed workstation lease.

## Running it

```sh
bun run test:run           # every src/*.test.ts standalone (not `bun test`), then brain, email, provider lanes
bun run test:related <file>...  # only the named test files, each in its lane
bun run type-check
```

This repository does not yet include the isolated bindings and secret
bootstrap required to run or deploy this Worker. The `dev` and deploy scripts
are maintainer-only until the public installation path described in the
[self-hosted boundary](../../docs/public/self-hosted-boundary.md) is complete.

## Runtime adapter boundary

Non-streaming conversation turns use `RuntimeAdapter` from
`@tedix/context-core/runtime-adapter`. The parent binds the canonical organization,
tedi, run and session before dispatch. The first adapter,
`cloudflare-runtime-adapter.ts`, receives only the already resolved conversation
facet and checks its configuration against those bindings.

The adapter consumes a parent-built context projection. Identity, memory,
habits, responsibilities and trust history remain Tedix-owned state; this change
does not migrate their existing D1, R2 or DO stores. Tool credentials, approvals
and memory writes remain behind the parent's existing scoped services. Admission
and cancellation are checked before dispatch and after return; the Cloudflare
facet continues checking through its parent during execution. A future remote
adapter also needs an authenticated scoped service transport and cooperative
cancellation before it can be admitted for real work.

The parent logs an attributed `returned` receipt. That receipt proves only that
the adapter returned, not that its answer or effects are correct. Streaming,
judge and synthesis paths retain their existing facet handoffs. The scripted
second adapter in `runtime-adapter.test.ts` checks local contract behavior with
the same identity and memory projection. It proves neither live remote
execution nor tenant-store residency on another host.

## Delegated research and budgets

Home resolves original Work references inside the selected organization before
enqueueing a child. Their canonical ids and bounded context travel separately
from the generated dispatch Work that owns execution. Ambiguous references
return candidates rather than a guessed id.

The child preflights required MCP callables with its own credential and receives
their exact schemas before inference. Missing tools or scopes fail closed. Native
source research needs a ready computer checkout, or, with no computer selected,
the plan's scratch `clone_repo`/`repo_load` tools. Preflight grants no permission;
Work comments still require existing Work write authority. Native research
without repository capabilities exposes no repository or workstation setup tools.

`maxToolCalls` and `deadlineMs` on a work order are enforced by a durable per-run
gate. Calls are admitted atomically before effects; retries retain consumption
and the original deadline. The deadline aborts active inference and MCP transport
and bounds waiting for other tools. Cancellation cannot undo an effect a provider
already accepted. Exhaustion settles through the normal ledger mirror with
`delegation_budget`, a partial-result notice, and no extra final-report inference.
Other organization and model budgets continue to apply independently.

## Durable turn admission

Each `AgentTediDO` admits at most two durable root turns at once, before
context assembly, tool construction and inference. Excess turns return
`turn_deferred`; `ChatTurnWorkflow` checkpoints the denial, sleeps durably for
15–30 seconds, and retries under a fresh step name. Deferral preserves delegated
Work lease renewal and never reports terminal completion. The in-memory slots
vanish with the isolate; durable workflow checkpoints own the waiting work.

Internal facet calls run within their root's slot and never reacquire admission.
Independent child enqueues return immediately and run through their own durable
admission. Interactive SSE and voice turns retain their existing admission path.
Native step retries and terminal reset redrives use a stable per-run spread to
avoid restarting the entire burst together.

Conversation `step.completed` rows and `_tr:step` logs include `heapProxy`:
prompt string characters and current/peak string or binary bytes held while tool
results are projected into Pi. These are payload-size proxies, not actual heap
measurements; they exclude object overhead and results already retained by Pi.

## Facet metrics (Analytics Engine)

Facet turn observability writes to the `RUNTIME_ANALYTICS` binding
(the Analytics Engine dataset declared in the installation manifest), because the co-located
`[conversation-facet]`/`[judge-facet]`/`[dangling-turn]` console lines are
request-context logs that Workers Logs samples away under load. Builders and slot orders live in
`@tedix/api-contract/schemas/mcp-analytics` (`FACET_TURN_ANALYTICS_*`,
`DANGLING_TURN_ANALYTICS_*`).

- `facet_turn` (blob1): blob2=surface (`mcp|sse|email|judge`), blob3=tediId,
  blob4=outcome (`complete|error`), blob5=errorClass, blob6=facetName hash;
  double1=turnMs (facet-reported), double2=totalMs (parent wall time incl.
  spawn/RPC and the full tool/model turn), double3=firstFacetTurn (1 on the
  conversation's first facet turn — spawn/hydration cost),
  double4=turnCount. Latency p50/p95 per surface describes completed calls; a
  long complete row is not orphan evidence:

  ```sql
  SELECT blob2 AS surface,
         quantileWeighted(0.5)(double2, _sample_interval) AS p50_total_ms,
         quantileWeighted(0.95)(double2, _sample_interval) AS p95_total_ms,
         sum(_sample_interval) AS turns
  FROM example_runtime_analytics
  WHERE blob1 = 'facet_turn' AND blob4 = 'complete'
    AND timestamp > now() - INTERVAL '1' DAY
  GROUP BY surface
  ```

  Error rate: same query with `blob4 = 'error'`, grouped by `blob5`.

- `dangling_turn` (blob1): blob2=surface, blob3=tediId, blob4=sessionKey
  hash; double1=ageMs. This means the recent-window transcript cache had an old
  trailing user row when a later turn arrived. It is a diagnostic correlation,
  not proof that the canonical D1 ledger lacks a run terminal; group by both
  tediId and session hash and correlate with `flywheel.get_orphan_run_health`:

  ```sql
  SELECT blob3 AS tedi_id,
         blob4 AS session_hash,
         sum(_sample_interval) AS weighted_sightings,
         max(double1) AS max_age_ms
  FROM example_runtime_analytics
  WHERE blob1 = 'dangling_turn'
    AND timestamp > now() - INTERVAL '7' DAY
  GROUP BY tedi_id, session_hash
  ```

## Configure available models

Before enabling inference, publish a system policy with slug `model-catalog`,
`scope: system`, `target: shared`, no organization owner, and active publication
metadata. Only the platform administrator may publish this policy. Its definition
contains `modelCatalog`, validated by `ModelCatalogConfigSchema`:

```json
{
	"modelCatalog": {
		"version": 1,
		"entries": [
			{
				"ref": "azure-openai/example-chat",
				"provider": "azure-openai",
				"modelId": "example-chat",
				"label": "Example chat",
				"reasoning": true,
				"tier": "balanced",
				"imageInput": "supported",
				"governance": {
					"weightAccess": "closed-weights",
					"residencyControl": "customer-provider",
					"routingMode": "fixed"
				},
				"lifecycle": "active",
				"maxOutputTokens": 16000,
				"reasoningEfforts": ["low", "medium", "high"]
			}
		],
		"fallback": { "version": 1, "maxTransitions": 0, "ladder": {} },
		"defaults": { "kernelRouteModelRef": "azure-openai/example-chat" }
	}
}
```

Both chats, tedi chat and workspace chat, list the catalog's entries in the
order they are published and by their `label`. Set `"hidden": true` on an entry
to keep it resolvable for stored choices while leaving it out of every chat
model picker; a `superseded` entry is left out the same way. Workspace chat
shows only the entries its deployment can run.

Set `defaults.personChatModelRef` to the entry a signed-in person's chat turn
runs on when they picked no model. It must be an entry chat offers. It applies
only where the organization, and a tedi the person picked, may use that model;
otherwise the turn keeps the model it would have used. Leave it out for no chat
default. Scheduled and other unattended turns never use it.

Configure provider credentials separately in your deployment. Environment model
names must also appear in this catalog. Fallback targets and optional Workers AI
defaults must reference entries in the same policy. Organization fallback settings
can select these entries but cannot create models or change their tiers.

New turns load the latest published policy. A missing, revoked, malformed, or
ambiguous newest version blocks selection rather than restoring an older version
or a compiled model list. An admitted run retains its validated catalog snapshot
across restarts; provider dispatch still performs current admission checks.
Bootstrap this policy in your own database before switching inference to this
version. This source checkout contains no Tedix Cloud model deployment list.

## Qualification receipt migration

Stop qualification before migrating an old ledger-model evaluation journal. From
the repository root, inspect the receipts, then copy them to a new directory:

```sh
bun packages/context-core/scripts/qualify-ledger-models.ts -w connect --organization <organization> --out <original-journal> --inspect-receipts
bun packages/context-core/scripts/qualify-ledger-models.ts -w connect --organization <organization> --out <original-journal> --migrate-receipts-to <new-journal>
bun packages/context-core/scripts/qualify-ledger-models.ts -w connect --organization <organization> --out <new-journal> --inspect-receipts
```

These commands are offline and make no provider calls. The migration copies every
file, preserves the original journal, and converts completed old indeterminate
CLI failures into interrupted receipts with unavailable transport details. It
refuses an existing destination, nested directories, symlinks, and unsettled old
receipts. Keep the returned before/after counts and hashes as migration evidence;
the new journal must have the same receipt count and `legacy: 0`.

Interrupted receipts still block qualification. Review the new receipt hashes
before creating a continuation manifest for the new journal; a manifest bound to
the original bytes cannot authorize the migrated receipt. Authorization denials
remain denied, and migration never permits replay of a possibly billed call.
