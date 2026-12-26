# @tedix/mcp — MCP Server

Connect AI assistants to your Tedix organization's tasks, project knowledge,
apps, decisions, and results through MCP. Tedix is a platform for agents,
apps, and work.

Cloudflare Worker that serves MCP tools through a stateless, per-request
`mountMcp()` (`@tedix/mcp-shared/transport`, MCP SDK v2). Every tenant gets its
own subdomain; every request resolves its app from D1 and builds the tool set
from configuration, so adding a tool never means adding a handler file.

Architecture overview: [MCP app platform](../../docs/public/mcp-app-platform.md).
Operating rules for changes in this directory: [`AGENTS.md`](./AGENTS.md).

## Responsibility and test map

| Responsibility                                               | Owner                                                                                                                                  | Coverage                                                                                                            |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Host routing, request access and protocol handling           | `src/index.ts`                                                                                                                         | `index.test.ts`, `base-domain-routing.test.ts`, `connect-organization.test.ts`, `subscriptions.test.ts`             |
| Aggregate resolution, caches and connection defaults         | `src/aggregate-tools-cached.ts`, `src/aggregate-tools-uncached.ts`, `src/aggregate-surface-cache.ts`, `src/aggregate-host-defaults.ts` | `aggregate-batch-resolution.test.ts`, `aggregate-cache-purge.test.ts`, `aggregate-host-connection-defaults.test.ts` |
| Namespace targeting and aggregate filtering                  | `src/codemode-targeting.ts`                                                                                                            | `scope-extraction.test.ts`                                                                                          |
| Tool-list projection, pagination and task/approval envelopes | `src/mcp-result-transform.ts`                                                                                                          | `mcp/tools-list-pagination.test.ts`, `mcp-result-transform.test.ts`                                                 |
| Provider wiring, discovery and flow composition              | `src/mcp/codemode-register-execute.ts`, `src/mcp/codemode-register-discovery.ts`, `src/mcp/codemode-flow.ts`                           | `mcp/codemode-catalog.test.ts`, `mcp/codemode-flow.test.ts`                                                         |
| Code execution, authorization, payments and read receipts    | `src/mcp/codemode-register-execute.ts`                                                                                                 | `mcp/codemode-telemetry.test.ts`, `mcp/codemode-auth.test.ts`, `mcp/codemode-isolation.workerd.test.ts`             |

`bun run test:memory` checks cold Code Mode construction in an isolated Worker
with a 128 MB V8 old-space budget, 5,791 retained fictional schemas and 20,422
compact tools. It denies outbound traffic and releases the Worker on exit.

The gateway runs bounded stateless programs; the persistent turn loop belongs
in `apps/tedi-runtime`. Browser and memory operations are configured provider
tools dispatched through `src/mcp/tool-execution.ts` and `src/mcp/handler.ts`.
The handler owns shared checks and dispatch. Internal RPC and REST calls share
`handler-internal-transport.ts`; catalog and projection calls use
`handler-native-transport.ts`. External REST, upstream MCP and stored JavaScript
execute in `handler-external-transport.ts`, `handler-mcp-transport.ts` and
`handler-code-transport.ts`. Credential resolution stays in
`handler-connection-credentials.ts` and the `credential-*.ts` modules.
Destructive approval starts in `src/mcp/destructive-approval.ts`. Payment
policy lives in `src/mcp/payments.ts`.

## What a tool is

A tool is a **D1 row**, not a TypeScript module. Each `app_tools` row names the
tool (`tool_id`, verb-first snake_case such as `list_skills`), its input schema,
the upstream it calls (REST, OpenAPI, another MCP server, or a platform
namespace), the scopes it requires, and any widget it renders. At request time
the single `ToolHandler` in `src/mcp/handler.ts` reads those rows and executes
whichever kind the row declares. To add or change a tool, change its row (via
the platform API or CLI); to change _how a kind of tool executes_, change
`ToolHandler`.

## Signed-out personal agent Sessions

A public MCP app listed in its organization's `metadata.personalAgentProtocol.mcpUrl`
verifies `Poppy-Version` and `Poppy-Session` before handling MCP requests without
account credentials. The API service checks the stored organization and app,
verifies the client's delegation and Session signature, then creates or continues
the Session in D1. Session identity grants no account permissions. Authenticated
apps retain their existing access requirements.

The organization settings accept `allowedClientIds`, `blockedClientIds`, and
`requestsPerMinute` (default 60). Counters are shared across Sessions and Worker
isolates. Client metadata and JWKS fetches use the SSRF guard with no redirects,
a five-second timeout per document and a 64 KiB body limit. The API Worker also
requires `global_fetch_strictly_public` to enforce the network boundary.

Session JWTs and fetched documents are never logged or stored. The internal
`sessionToken` field is covered by RPC development-log redaction. Verification
failures contain only protocol error codes. Sessions store pseudonymous IDs,
the declared version and ended state; delegated keys may change between requests.
New Sessions emit an app-scoped lifecycle audit event with static metadata.
Continuations, rate counters and rejected JWTs do not add governance audit rows.

Replay decision: this signed-out entry does not store JWT `jti` values. The
protocol permits accepting a replay within the 60-second freshness window;
request method, URL and any independently verified access token remain bound.
Tool authorization and operation idempotency remain separate requirements.

To publish tasks, set `metadata.personalAgentProtocol.interfaces` on the
organization to `{ excludedTasks: [], feedback: true }`. Exclusions are stored
in that organization's metadata; each has a `task` and optional
`alternative.instructions`. Discovery then advertises `GET /mcp/poppy/tasks`
on the configured public MCP host. It verifies the request's Session and returns
`excluded_tasks`, the existing app's allowlisted `skill_index`, and the feedback
endpoint when enabled. Skills use HTTPS URLs with digests of the served Markdown.
Only `mcpConfig.publicSkillSlugs` publishes skills; private, draft, archived,+tedi-owned and other-app skills remain excluded.

`POST /mcp/poppy/feedback` requires a verified Session and accepts `task` (at most
200 characters) and `description` (at most 2,000). It returns 202 with no body
after the shared agent-review intake persists the report. The intake must be
configured in the installation; redaction, per-organization throttling,
deduplication and the daily cap apply. Protocol reports carry their organization
but no invented repository SHA, fit score or user attribution. Invalid reports
return `invalid_request`; unavailable intake returns 503.

To offer a signed-out Company Agent, configure
`metadata.personalAgentProtocol.companyAgent` with an organization-owned `tediId`,
a public `description`, and `publicInstructions`. Discovery lists the Poppy
conversation endpoint under `agent.protocols`. Only those public instructions
and the visitor's conversation reach the model; internal memory and tools are
unavailable. The configured tedi must use the Agent runtime. Keep its identity
stable while conversations are retained: protocol state lives in its runtime.

The endpoint supports new messages, events with `cursor` and capped `wait`,
handoff, handoff cancel, close, and linked Direct Conversations. Requests are
deduplicated by client and User ID across Sessions and conversations. Events and
request receipts are retained with the tedi's durable state; no event expiry or
SSE streaming is offered. A Company Agent does not initiate Direct Conversations;
the personal agent starts them with a first message and `parent_conversation_id`.

Optional `companyAgent.handoff: { userId, projectId }` routes a visitor's request
to a person through the existing OS inbox. Both targets must belong to the
organization. The card explicitly says the reply will be shared with the
personal agent. Polling reconciles the person's answer into the conversation;
only a recorded response from that person is labelled human. Further visitor
messages create reply cards. Cancel or close withdraws open cards on the next
protocol request. Without a configured recipient, the agent explains that no
person is available. This does not grant account access.

`companyAgent.messageContent` holds approved `disclosures` and `links`. The model
names them with markers; `apps/tedi-runtime/src/poppy-message-content.ts` strips
the markers, attaches the configured content and stores the full message. Each
read is projected for that request's `Poppy-Extensions`: undeclared content moves
into `text`.

### Operations

`metadata.personalAgentProtocol.operations` lists tools a personal agent may use
only with an approved operation (extension version 3, on MCP calls only; no API,
website or conversation operations). `src/mcp/personal-agent-operations.ts` runs
as a stage of the destructive-approval decision, after annotation, rate and
address checks and organization policy. The API service
(`apps/api/src/services/personal-agent-operation.ts`) decides:

- An operation nobody approved is not stored. Its `operation_id` and `revision`
  carry keyed digests over the organization, app, tool, agent, user, account,
  expiry, terms and tool configuration.
- The first valid approval inserts one `poppy.operation` row in the approval
  history. Its ID comes from the operation, so concurrent approvals cannot both
  run. The row keeps the approver, reference, terms, attempts and first answer;
  the answer also gets an execution receipt.
- The downstream `Idempotency-Key` comes from the operation and stays the same on
  every attempt.
- HTTP 503 with `Retry-After` means no answer is recorded. A timeout, a 5xx or a
  thrown error is unknown; an upstream tool error or a 4xx is the answer; 425 and
  429 did nothing and may run again. An unknown action runs again only with
  `repeatSafe`.

Code Mode, tools that need payment and transports other than `external` and `mcp`
are refused for listed tools. Authenticated callers keep the normal approval gates.

Deploy the API, MCP edge and tedi runtime through the installation's release
procedure before enabling Company Agent discovery. No core database migration
is needed for its runtime-local SQLite state.

For staging acceptance, generate a validator identity with the company kit's
`keygen`, host its public metadata and JWKS, and configure that staging
organization's client policy. Run the foundation milestone with `--probe-session`
against the advertised tasks endpoint, then run `check --milestone interfaces`.
Check issuerless MCP by hand: a valid Session can initialize and list/call only
the app's public tools, while absent, invalid and ended Sessions are rejected.
Never install validator test identities in a production allowlist.

## Scope enforcement: two gates

A registered tool is guarded by exactly one of two gates, and a tool registered
after the first gate runs is unguarded unless it gets its own check:

- **Request-level edge gate** — `enforceMcpAccess()` in `src/mcp-access.ts`
  evaluates the resolved app's tools before dispatch. Required scopes come from
  the app's policy mode, its explicit `toolScopes` map, or per-tool
  `authRequired`.
- **Native dispatch gate** — `home__*` tools are merged into the tool set after
  the edge gate has run, so they are checked at dispatch by
  `enforceNativeToolScopeGate` in `src/mcp/tool-registration-policy.ts`.

Never add a tool without deciding which gate owns it.

## Develop and test

```bash
bun run dev                        # http://localhost:3000, local state only
bun run --cwd apps/mcp test:run    # Node unit tests + the workerd project
```

From a public checkout, `bun run dev` runs against isolated local state: no
shared database, no remote bindings, no secret provider. Anything that needs a
live tenant is out of scope for the local loop.

`vitest.config.ts` has two projects. `node` runs the unit tests; `workerd`
runs every `*.workerd.test.ts` inside local workerd, so `test:run`, `test:ci`,
and the pre-push `vp test related` query all reach it.

### Verify event authorizer outages

Leave `MCP_EVENT_AUTHORIZER_TEST_ORG_ID` unset for normal operation. For a live
check, set this Worker binding in private release configuration to the verified
UUID of Tedix Checks (test). With the isolated test caller's authorized OAuth
grant, send `X-Tedix-Event-Authorizer-Test: timeout` on an `events/stream`
request whose feeds all target that UUID, or on `events/subscribe` and
`events/unsubscribe` for one accessible Interaction in that organization.
The switch simulates the timeout after the live access checks and before
opening the stream or changing a webhook subscription.

Check for HTTP 500 and JSON-RPC `-32603` with `retryable: true` and
`retryAfterMs: 5000`. Use a rejected OAuth bearer as a control and check for
an access-denied code with no retry fields. Capture the deployed SHA from
`/health` and the response's Cloudflare Ray ID for each request. Clear the
binding after the check.

### Verify the platform MCP fixture from an independent Check

The private API release configuration can set
`PLATFORM_CHECK_VERIFICATION_GRANT` for one Check. Its JSON fields are
`organizationId`, `checkWorkItemId`, `checkWorkVersion`, `testOrganizationId`
and `expiresAt` (UTC). Use the Check's organization and a different,
designated test organization for the billing read. Leave the binding unset
outside the verification window.

From the Check's own running, admitted external-agent session, call
`home.verify_platform_check` with `checkWorkItemId` and `attemptId`.
The result includes the selected tools' MCP parameter schemas, the
confirmation-stage probe, usage-reset counts for the test organization and an
audit ID. The probe does not run platform tools or issue approvals. Save the
audit ID and the observed results on the Check.
