# @tedix/api

Tedix's Cloudflare Worker for the tenant control plane, Home/kernel conversations,
shared data access, and durable workflow orchestration.

## Overview

Tedix OS, the CLI, MCP apps, and internal Workers call contract-backed API
procedures. The API owns authentication, authorization, orchestration, and
response normalization; shared Postgres queries live in `@tedix/db`. The embedded
widget's conversational runtime is owned by `apps/tedi-runtime`.

The implementation is organized around these boundaries:

| Source                                               | Responsibility                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| [src/index.ts](src/index.ts)                         | Worker entrypoint, Durable Object exports, and lazy workflow shims |
| [src/worker-app.ts](src/worker-app.ts)               | HTTP route composition, scheduled and queue dispatch               |
| `src/http`                                           | HTTP middleware, RPC/REST handlers, docs, media, and webhooks      |
| [src/rpc/routers/index.ts](src/rpc/routers/index.ts) | Lazily loaded contract namespaces                                  |
| [src/rpc/orpc.ts](src/rpc/orpc.ts)                   | Request context and authentication/authorization primitives        |
| `src/kernel`                                         | Durable Home/kernel transport and execution infrastructure         |
| `src/workflows`                                      | Durable orchestration implementations                              |
| `src/services`                                       | Application services shared by routes and workflows                |
| `src/integrations`, `src/webhooks`                   | Provider clients and inbound callbacks                             |

Contracts and schemas live in
[@tedix/api-contract](../../packages/api-contract).
Import contracts for typed clients; the `@tedix/api/rpc` export points to the
server implementation tree.

The memory browser reads organization memory through
`src/services/memory-owner-read.ts`. This boundary derives reader identity
from the authenticated request context, checks read permission and current
workspace visibility for scoped reads, and replaces caller-supplied tedi IDs
before dispatch. It accepts only browse and recall operations; raw fact
access and mutations require their own policy integration. Browse retains
inspection visibility, while recall applies the existing review and use
policies. The browser still uses core Postgres; the runtime port is available
for the coordinated cutover, with no automatic storage fallback.

## HTTP surfaces

HTTP modules in `src/http` register routes and middleware;
[src/worker-app.ts](src/worker-app.ts) composes them in order. Authentication
and authorization are specific to each procedure or endpoint.

| Path                                                                                                      | Purpose                                                |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `/rpc/*`                                                                                                  | oRPC procedures used by Tedix clients and Workers      |
| `/v1/*`                                                                                                   | Explicitly published REST operations, a subset of RPC  |
| `/v1/models`, `/v1/chat/completions`                                                                      | OpenAI-compatible inference for organization members   |
| `/openapi.json`, `/docs`                                                                                  | Public REST specification and API reference UI         |
| `/health`                                                                                                 | Worker health and revision metadata                    |
| `/health/workspace-do`                                                                                    | Workspace worker health and its own deployed commit    |
| `/health/skill-runtime`                                                                                   | Skill runtime version visible through the API binding  |
| `/kernel/ws-token`                                                                                        | Scoped token issuance for kernel voice                 |
| `/kernel/voice/*`                                                                                         | Home voice transport and transcription                 |
| `/webhooks/descope/audit`, `/webhooks/descope/signup-status`, `/webhooks/stripe`, `/webhooks/stripe/test` | Provider callbacks with endpoint-specific verification |
| `/webhooks/repository-observer/:orgId/:projectId`                                                         | Repository observer callbacks from GitHub Actions      |
| `/webhooks/provider-events/:adapter/:channelId`                                                           | Provider event callbacks for subscribed channels       |
| `/webhooks/app-triggers/:orgId/:gadgetId/:triggerId`                                                      | Workspace app trigger deliveries                       |

Health routes are public and return only liveness and release metadata, with no
tenant state. Each webhook is unauthenticated at the HTTP layer and verifies the
caller in its handler:

| Webhook                                                      | Verification                                                                                                |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `/webhooks/descope/audit`, `/webhooks/descope/signup-status` | HMAC-SHA256 signature in `x-descope-webhook-s256`                                                           |
| `/webhooks/stripe`, `/webhooks/stripe/test`                  | Stripe signature, for live and test mode respectively                                                       |
| `/webhooks/repository-observer/:orgId/:projectId`            | GitHub OIDC signature, audience, repository, ref, workflow and payload SHA, checked against tenant settings |
| `/webhooks/provider-events/:adapter/:channelId`              | Per-channel hashed capability, provider resource identity and an active subscription                        |
| `/webhooks/app-triggers/:orgId/:gadgetId/:triggerId`         | Per-trigger HMAC signature and timestamp, then the app, workspace and trigger                               |

Media, artifact, export, sharing, and branding endpoints also live in
`src/http`. The REST operation inventory is
[src/rpc/public-rest-operations.ts](src/rpc/public-rest-operations.ts).

With Postgres, `GET /health` includes the build's `requiredMigration`. If a
required migration is missing, health and API requests return HTTP 503 with
`schema_behind` and the missing migration name. Each isolate checks the ledger
once. After applying a missing migration, start fresh isolates to recheck it.

## Development and validation

From this directory:

```bash
bun run dev
bun run types:check
bun run type-check
bun run test:run
```

Install workspace dependencies from the repository root with
`bun install --frozen-lockfile`. Default development uses isolated local state
and omits remote-only capabilities.

The API's `postgres` test project and `bun run eval:filing` use a disposable PostgreSQL 17
server in Docker, shared by the test runs on this computer, and apply the core migrations. Set `TEST_POSTGRES_URL` to
a loopback test server with permission to create databases to reuse that
server instead. Durable Object and dedicated D1 fixtures still use SQLite.

Non-secret configuration and binding declarations live in
[wrangler.jsonc](wrangler.jsonc); secrets use the installation's configured secret provider.
Invited share email codes require `SHARE_EMAIL_FROM` to contain a sender address
authorized for the installation's `EMAIL` binding. Configure it in the operator
overlay before releasing the email-code flow; missing configuration logs a delivery
error while preserving the same public reply for every recipient.
Own-account deployment requires an installation manifest and operator-owned
resources; see [installation manifests](../../docs/public/installation-manifests.md)
and the [self-hosted boundary](../../docs/public/self-hosted-boundary.md).

## Browser RPC timings

Authenticated OS RPC responses expose `Server-Timing` phases: `os-tenant`
covers hostname and tenant resolution, `os-session` covers the remaining host
handling before proxying, and `os-api` covers the service-binding call until
response headers arrive. `os-total` contains those three phases. Inside
`os-api`, `api-rpc` measures API route handling, including context creation,
lazy namespace loading, auth and the procedure. The `auth-jwt` and
`auth-identity` entries describe authentication.
The totals contain the inner phases; do not add them together. Worker startup,
browser transport and body download are outside `api-rpc`, so acceptance
measurements must still time each browser call through its consumed body.

## Runtime connection approvals

`TEDIX.connectionsCall(slot, { appId, toolId, arguments, approvalRequestId? })`
resolves the live Workspace slot under both the signed and current manifest
grants and build/owner role. Preview, guest, external-agent and use sessions
cannot execute connection calls. Personal accounts require their exact owner.

The adapter supports installed `mcp` and `external` tools declared
`connectionReadOnly`, with read-only annotations and a reviewed
`personalResourceBinding` path mapping for that resource type. Every mapped
argument must identify the slot's exact provider resource. The installed app
must pin the same provider, account and connection scope; required OAuth scopes
must match the tool's scopes. Account-wide tools and effectful calls are refused.
This adapter does not provide approval for sends, consent or user presence.

Each call first enters the existing OS `mcp.tool_call` approval queue. Existing
policy requires an active organization owner/admin to request approval and an
active owner/admin approver at retry. Build access alone is insufficient.
Standing OS rules use the existing rule sweep and canonical resolution path.
Pending, rejected, cancelled, expired and consumed requests never dispatch.
Approving runs the stored call once before its 24-hour expiry; a run the
platform itself failed (tool lookup, transport, a cut-off run) can be tried
again by an owner or admin while the approval is unconsumed
(`tediApprovals.retryExecution`, "Retry" in Approvals). A gateway tool-limit
refusal queues the unconsumed call for automatic retry after its stated wait;
the existing two-minute approval sweep resumes it while approval remains valid.
Approvals shows queued, running and failed calls on its default tab.
Retry appears only when the server accepts it. A cut-off run the gateway
already consumed may have reached its target, so it shows "Outcome unknown"
and never runs again; a failure only the requester can fix names who must send
it again. An owner or admin can dismiss either (`tediApprovals.dismissExecution`,
audited as `approval.execution_dismissed`); a dismissed call never runs again.
The approval fingerprint includes the app revision, slot, live resource,
account grant, tool configuration and provider arguments; changing any of these
requires a new approval.

Approved reads use the canonical MCP gateway with `connections.read`. The
gateway checks the expected tool configuration, selected account and scopes
before resolving current credentials and applying its own policy. Provider
tokens stay inside that path. Human-required results are returned unchanged;
the adapter never satisfies them or starts a consent flow.

## Session event bodies

Session uploads keep ordering, ownership and processing state in the core
database. Every event's message text, activity and inference receipts live in
an immutable, compressed object in the private `TEDI_R2_BUCKET` binding (EU in
the production installation). Readers resolve the row's `body_r2_key`; a
missing pointer, a missing object or a corrupt object fails the read rather
than returning empty transcript text. Event rows and objects are retained so
reports and replay still work.

## Azure startup credits

Use a dedicated billing profile whose USD credits match one existing enabled
provider pool. Invoices can use another currency. The job reads the `CostUSD`
measure and treats pending eligible charges as deductions regardless of sign.
Confirm the grant amount and expiry with the owner. Leave the
budget unset unless the owner has chosen one. The fleet job on Postgres checks
every three hours for balances at least 12 hours old or missing.

Give an Entra service principal read access at the billing profile to
[Credits Get](https://learn.microsoft.com/rest/api/consumption/credits/get)
and [Cost Management Query](https://learn.microsoft.com/rest/api/cost-management/query/usage).
Verify both reads for the offer. A sponsorship portal alone or an inference
key cannot supply these readings. Keep unsupported offers on manual updates.

Bind the production Worker to the Entra app using a federated credential.
Use the account issuer and exact deployed Worker subject reported by Cloudflare,
with audience `api://AzureADTokenExchange` and binding `AZURE_BILLING_OIDC`.
The Worker exchanges a short-lived assertion for each refresh.

Set the private deployment variable `AZURE_CREDIT_PROFILES` to a JSON array. Each object
needs `organizationId`, `providerId` (for example `opencode/azure`), `originalUsd`
and `expiresAt` matching the pool, plus `tenantId`, `clientId`,
`billingAccountId` and `billingProfileId`. Bind each profile and pool once.
Remove the binding before replacing the provider or grant.

The balance records the observation time. Profile-wide pretax costs can lag
and include charges ineligible for credits. The job records UTC spend since
Monday for weekly budgets and since midnight otherwise. It preserves prior
Work spend and caps remaining credits at the previous balance less new Work
spend. Empty or incomplete reads leave the previous observation in place.

## References

- [Cloudflare architecture](../../docs/public/cloudflare-architecture.md)
- [Getting started](../../docs/public/getting-started.md)
- [Agent operating rules](AGENTS.md)

Licensed under AGPL-3.0-only.
