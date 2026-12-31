---
summary: "Platform identity, principals, credentials, RBAC/FGA, and auth middleware"
read_when:
  - Updating auth middleware, Descope integration, RBAC/FGA, API keys, or AIH
  - Debugging user, service, tedi, external-agent, or MCP authentication
title: "Platform auth"
---

# Platform Auth

Tedix UUIDs are the source of truth for organization, user, tedi, service, and
external-agent principals. [Descope](https://docs.descope.com) is the identity
adapter: it proves external identities and supplies Agentic Identity Hub (AIH)
OAuth, FGA, Token Vault, roles, and scopes, but a Descope subject is never Tedix
authority by itself. This doc owns platform identity and authorization; MCP-edge
discovery and per-tool enforcement are summarized in
[MCP runtime](../mcp/runtime.md).

Authorization is layered. Federation proves who authenticated, not what they may
do. Descope issues identity and policy-filtered scopes, FGA holds app/tedi
relationships, core Postgres holds Tedix-local capability config, and the MCP edge enforces
per-tool scopes before execution.

```text
          Descope: AIH (OAuth 2.1) · FGA · Token Vault · users · policies
                 │                       │                        │
        Tedix OS (os.*)          MCP edge (*.mcp.*)        Tedi runtime
        Descope session JWT      AIH OAuth + scopes        service binding / tedi JWT
                 └───────────────────────┼────────────────────────┘
                                   API (oRPC + OpenAPI)
```

## Principals

`principal_identities` maps an exact `(provider, issuer, subject)` tuple to one
Tedix principal of class `organization`, `user`, `tedi`, `service`, or
`external_agent`. The tuple is globally unique; rebinding fails closed and
revocation keeps the row for audit. Users are global; other classes are
organization-scoped. Validated JWT paths resolve the mapping after normalizing
the issuer. New code uses `@tedix/auth/external-identity` and
`@tedix/db/queries/principal-identities`; do not add provider-id lookups.

Human profile ownership is deliberately asymmetric, not bidirectional sync:

| Concern                           | Owner                                                                        |
| --------------------------------- | ---------------------------------------------------------------------------- |
| Canonical user                    | Tedix UUID bound in `principal_identities`                                   |
| Verified email                    | Descope; the Tedix copy refreshes on bootstrap or explicit sync (no webhook) |
| Display name, avatar              | Tedix; provider claims fill only missing values and never overwrite          |
| Password, MFA, recovery, sessions | Descope only                                                                 |
| Membership presentation           | Tedix, following the canonical profile                                       |

### CMS platform authority

An account role and an OAuth grant are separate. Human Connect tokens may identify a platform admin without carrying roles or `platform:admin`; ordinary MCP domain `.admin` scopes do not satisfy the CMS transfer gate. Eligible humans explicitly request `tedix login --scope-profile platform-admin` and approve the separate **Platform administration** choice. Ordinary presets exclude it. Grant issuance and use verify the current top-level Descope project role; a tenant role with the same name does not qualify. CLI auth status reports credential authority, not live account eligibility.

For native tedis, MCP resolves the current capability profile and constructs `X-Tedix-Tedi-Id` and `X-Tedix-Tedi-Scopes` on its CMS service request. CMS honors platform scope only after verifying the service secret and matching the tedi actor/id. Public headers and service/kernel actors do not supply tedi authority. Existing selected-organization checks at Connect and platform cross-organization semantics remain in force.

## Replacing the CLI OAuth client

The CLI's OAuth client id is a metadata URL (CIMD), `TEDIX_CLI_OAUTH_CLIENT_ID`
in `packages/auth/src/oauth-client-registration.ts`, re-exported as
`TEDIX_OAUTH_CLIENT_ID` by `packages/cli/src/oauth-provider.ts`. The metadata
document is served by `apps/os/src/oauth-client-metadata.ts`. To replace the
client:

1. Publish the new metadata document at its new URL, and keep serving the old
   one until step 4.
2. Change the id constant and ship a CLI release. `TEDIX_OAUTH_CLIENT_ID` in the
   environment overrides the constant for one invocation (for testing).
3. Installed CLIs compare the client id in each stored login with the expected
   one (`usesRetiredTedixOAuthClient`, `packages/cli/src/oauth-client-policy.ts`). A
   mismatch on a Tedix-hosted MCP URL makes `resolveStoredLoginAuth` return a
   `loginError` ("uses a retired Tedix CLI OAuth client. Run `tedix login
   --workspace <name>`") before any token is read or refreshed. Logins against
   external authorization servers are never judged retired.
4. Delete the old client only after the fleet has had time to re-login.

There is no grace period in the CLI. The check runs before refresh, so an old
stored login is not reused, refreshed or silently re-registered: every command
that resolves that workspace's stored login fails with the re-login message
until `tedix login` stores a login for the new client. Refresh tokens already
issued stay valid server-side until the old client is deleted or the grant is
revoked, but the CLI never presents them. Environment-token and external-agent
credentials are resolved separately and are not affected.

`tedix login` builds its provider with `loadStored: false` and the expected
client id, so re-login never reads the old client's registration, and the new
login overwrites the workspace entry. The authorization server keeps one grant
per user and client, so a second consent for the same client revokes the first
(observed on the Descope side; the CLI does not enforce it). The old and new
ids are different clients, so the new login does not revoke the old grant; it
lapses when the old client is deleted.

## Credentials and boundaries

| Boundary                       | Credential                                                    | Tenant check                                         |
| ------------------------------ | ------------------------------------------------------------- | ---------------------------------------------------- |
| Human app → API                | Descope session JWT via the auth host                         | Selected `dct` + Tedix membership/FGA                |
| MCP client → MCP               | AIH OAuth JWT                                                 | Claims + tool scopes + app checks                    |
| External coding agent → MCP    | Short-lived AIH M2M JWT for a registered principal/session    | Client tags + active principal/session + scopes      |
| Tedi → assigned app / peer MCP | Short-lived AIH JWT from `mcpCredentials.resolve`             | Tedi lifecycle + org match + FGA assignment          |
| Tedi runtime → API             | Descope access-key JWT, `entityType: "tedi"`                  | `tediId`/`descopeUserId` claims + FGA + tedi profile |
| MCP edge → API                 | Service binding + forwarded principal + `X-Tedix-Mcp-Tool-Id` | The edge's per-tool decision                         |
| Tedix tool → vendor API        | Token Vault credential                                        | User or tenant credential scope                      |
| Worker → Worker                | Service binding                                               | Exact delegated API scope only                       |

A service binding authenticates transport, not the procedure: a bare binding
fails `withAuthorization` unless it carries an exact delegated scope or a
verified MCP tool attestation. Shared MCP service-binding principals start with
no capabilities. `PLATFORM_SERVICE_TOKEN` proves possession of a shared secret
only; it never implies `*`, `platform:admin`, or `tedi:admin`, and exists for
local/raw-HTTP paths. New paths use named service bindings.

### API keys (`sk_*`)

Per-organization automation keys, stored as SHA-256 hashes with scopes, an
optional IP allowlist, and expiry. `sk_test_` / `sk_live_` are labels only and
do not select a data environment. API keys are rejected on `/mcp`.

- `organizations.rotateApiKey` replaces the hash in place, returns the raw key
  once, keeps the old hash valid for a 24-hour grace period, and requires
  step-up.
- Keys are constrained by `createScopeMiddleware`, not RBAC. `*` satisfies
  wildcard-aware guards; `platform:admin` does not satisfy unrelated machine
  scopes.
- OS fleet-runner mutations accept only a key with the literal `os:fleet-run`
  scope (not `*`, not `platform:admin`); only a platform principal may mint it.

### External-agent sessions

Coding agents open an immutable Agent-Session at the MCP gateway's no-store
`POST /external-agents/session`, then receive a short-lived MCP credential.

- Identity reads use a shared read-retry with a five-second deadline; a
  timed-out read is never replayed. Transient failures surface as 503
  (`session_backend_unavailable`), not invalid credentials.
- Issuance exchanges the verified enrollment or workload identity for an
  internal token with an exact MCP audience and a lifetime of at most five
  minutes, capped by enrollment expiry. It creates no Descope client. The
  signed subject names the session and the actor names its principal. A
  conditional database insert rechecks active enrollment, principal and session
  before returning each bearer; concurrent requests create independent tokens
  without a shared provider registration or registration lock.
- Every bearer has a `session:<jti>` revocation row and a persisted scope
  envelope. Gateway checks require that live row and intersect its scopes with
  the signed request, current principal ceiling and resource-approved scopes.
  Fresh approval checks bypass resource caches. Empty scope requests fail.
  Existing Descope session clients remain valid until expiry or revocation;
  the reaper drains them. Local session and federated credentials are expired
  locally, never passed to Descope's client deletion API.
- The API Worker variable `EXTERNAL_AGENT_TOKEN_EXCHANGE` is the canary switch
  (`apps/api/src/services/external-agent-token-exchange-canary.ts`). Unset or
  `on`, every session exchanges. `off`, every session uses the leased provider
  path: one Descope client per session and resource, minted or refreshed only
  under the issuance lease, reused by the reuse selector while Descope verifies
  it, and drained by the reaper. A comma-separated list of `organizationId` or
  `organizationId/principalId` entries exchanges for that cohort only; any
  other value falls back to the leased path. Each issuance logs
  `external_agent_mcp_issuance_path` with its path, so a canary window can
  compare issuance volume with `createDescopeMcpServerClient` phases.
- The CLI caches the session token until near expiry, bound to workspace,
  principal, session, gateway, key, and scopes. A timeout keeps the session;
  retry with it rather than creating a new identity.
- **Workload identity (experimental).** GitHub Actions may exchange its OIDC
  token instead of storing an API key. Only GitHub's issuer, `RS256`, the Tedix
  audience, an exact `repo:` subject bound to an active principal, age ≤ 10
  minutes, and a `jti` are accepted. `(issuer, jti)` is consumed atomically; the
  assertion is never stored or forwarded. The principal's
  `metadata.allowedScopes` is an upper bound, and escalation fails rather than
  being intersected. The gateway never takes the organization from the request
  body. Suspending the principal is the stop switch.
- Every principal needs a `metadata.allowedScopes` ceiling to act through MCP or
  CMS; a missing one is refused. Only `owner_user`, bounded by its owner's own
  sign-in, may have none.
- An owner/admin may end an abandoned session with
  `retire_abandoned_external_agent_session`. It refuses active Attempts, ends the
  session, deletes any legacy Descope MCP clients, revokes the credential rows, and
  emits `external_agent.session.retired_abandoned`.

### Worker ingress

`WORKER_INGRESS_POLICY` in `scripts/worker-ingress-policy.ts` classifies every
Worker as public, app-authenticated, or
service-binding-only and pins `workers_dev` / `preview_urls`;
the gate (`--strict` in `lint:repo`) compares it with every app's
`wrangler.jsonc` or `cloudflare.config.ts`.
Route-bearing Workers need a verified guard or an inline `authz: public` reason
per route. `scripts/lint-authz.ts` flags by-id lookups that never bind the
caller's organization.

Cloudflare Access is an additional ingress layer, not product auth.
`cloudflareAccessPrincipalIdentity` (`packages/auth/src/principal-identity.ts`)
adapts the runtime-verified `ctx.access` identity (exact audience and account,
never headers), which must still resolve through `principal_identities` and
pass the usual tenant, FGA, and scope checks.

## Browser sessions

- Tedix OS (and its CLI picker), private Docs, and CMS admin share one Descope
  identity but each holds its own host-only `HttpOnly` product session.
- The token carries `sub`, the selected tenant `dct`, and that tenant's
  flattened `roles[]` and `permissions[]`.
- `apps/session-broker` on the auth host is the only refresh owner. Product
  Workers receive one-time grants over service-binding RPC and keep short-lived
  JWTs in their own cookies. `packages/auth/src/mount-session-broker.ts` is the
  single mapping from surface to cookie names, callback paths, and start
  provenance.
- A signed-out cross-site navigation is redirected to the same-origin bounce
  `GET /auth/session-broker/continue?redirect_to=…`
  (`packages/auth/src/product-session-broker.ts`), which then starts the flow.
  The bounce relays only a validated relative path. Allowing cross-site
  navigations at `start` itself was rejected: it would exempt the very request
  the check protects.
- OS browser RPC is same-origin; the Worker translates the session to Bearer
  server-side. Only explicit step-up operations create a bearer client.
- `cms-runtime` strips the product cookie and any browser `DS` before Worker
  Loader dispatch and supplies an internal `DS` cookie derived from the broker
  JWT. The CMS template verifies the JWT against Descope JWKS with an exact
  issuer and an optional exact `aud`.
- Org resolution (`apps/api/src/rpc/descope-identity-resolution.ts`) maps issuer + `dct` through
  `principal_identities`; slug reconstruction is forbidden.

### Browser agent seats

A browser helper signs in with its own invited account. An administrator can
mark its membership as `browser_agent` and link a different active human in
the same organization through `members.setMemberIdentity`. The seat must have
the `member` or `viewer` role. This uses the existing browser login and does
not create a harness Agent-Session or delegate the represented person's access.

The older `external_agent` member kind is a display label. It does not activate
seat restrictions. Converting one requires an explicit identity update, a
member/viewer role, and the represented human's canonical user id. Existing
admin accounts with agent display labels retain their access until converted.

API authentication resolves the seat from live membership on each request.
Token permission claims and custom membership grants cannot lift a seat above
its role. Audit actors, workspace creators and Work comment activity identify
the seat's canonical user as `external_agent`; audit and comment metadata keep
the represented person in `browserAgentSeat`. Home ingress events persist that
author and force agent origin. Home and Work display the agent and its owner.

`members.suspendAgentSeat` lets an active human seat owner or organization
administrator retain the membership as `deactivated`. Existing browser
credentials then fail the next authenticated API request. Team exposes this
as **Suspend agent** in the identity dialog. After deactivation, the API asks
Descope to log out all sessions for the seat's linked provider user ID. Provider
failure is reported without reopening the seat; repeating suspension retries
revocation. The audit records deactivation and successful provider revocation
separately. This logs the agent out across its provider sessions, including
other organizations using that identity.

Voice token issuance and upgrades also require live active membership, including
the browser seat's human owner and restricted role. Open voice and dictation
sockets recheck membership every five seconds and close when access is lost or
the check fails. Chat sockets repeat their API authorization every three seconds
and close on a 401 or 403; while the check itself fails, the socket stays open
and the next check decides. Collaboration rooms close a browser editor at once on
a workspace access event and recheck every 45 seconds (`COLLAB_ACCESS_CHECK_MS`);
explicit workspace shares cannot retain a deactivated organization's seat. Sign-in, mailbox control and consent remain
with the human.

## Waitlist gate

Signup is gated in the Descope sign-up-or-in flow. Two user attributes hold its
state, and Tedix keeps no copy:

| Attribute          | Written by                        | Meaning                                                         |
| ------------------ | --------------------------------- | --------------------------------------------------------------- |
| `signupSubmission` | The signup flow, as its last step | `submitted`: the application is finished                        |
| `waitlistStatus`   | Reviewers and member invitations  | `approved` or `rejected`: the decision. Blank means no decision |

Each attribute has one kind of writer, so a signup retry cannot erase a
decision. Older records can also hold a stored `waitlistStatus: "pending"`.

`user.invite` leaves `waitlistStatus` unset, so member invitation must also mark
the invitee approved or a valid invite is bounced at login.

**Reviewer queue.** `waitlist.list` with `status: "pending"` returns every
person who has no decision and either submitted an application with a verified
phone or has a stored `pending`. Pages are zero-based. The query
(`apps/api/src/services/signup-queue.ts`) reads all matching users from Descope
and drops decided people before it takes a page, so rows and `total` agree. If
Descope returns an incomplete list, the call fails instead of showing part of
the queue. A blank status, a verified email or an agent (`entityType: "tedi"`)
is never an application. The `unset` filter inspects one page of user records
for diagnostics.

**Confirmation route.** Before the flow shows Pending, its Generic HTTP
connector posts `{"userId": "..."}` to `/webhooks/descope/signup-status`. The
connector signs the body with the `DESCOPE_WEBHOOK_SECRET` value. The answer is
`{"status": "..."}` with one of:

- `in_queue`: reviewers can see the application now.
- `approved` or `rejected`: a decision exists, even one made a moment ago.
- `not_visible`: none of these. Agents without a decision, blank records and
  unknown IDs get this answer.

The route runs the reviewer query for that one person and never writes. A bad
signature gets 401, a missing secret 500 and a provider failure 503. The flow
must show a retry screen for `not_visible` and for every response other than
200, and Pending only for `in_queue`.

**Approval and the phone step.** Approval ends the flow at once, so
`waitlist.updateWaitlistStatus` refuses to approve a person who has no verified
phone. They finish signup first. Rejecting them is allowed. People who already
belong to an organization were invited and can be approved without a phone;
member invitation writes its approval directly and is not affected. The admin
API never writes `pending`; it only confirms an application that is waiting.

The Descope flow owns returning signup. It must send an applicant back to the
first unfinished required step, including phone verification. Invited Tedis and
other accounts without an application follow their own sign-in path. Release
this API before a flow that writes `signupSubmission`, and validate the flow in
an isolated test project first.

## RBAC

Descope is the RBAC source of truth; `roles[]` and `permissions[]` arrive in the
JWT and are enforced by `withPermission()` plus UI gating.
`ROLE_PERMISSION_GRANTS` (`packages/auth/src/rbac-definitions.ts`) is the baseline that
`bun packages/auth/scripts/sync-descope-rbac.ts --apply` provisions and the fallback used when a token has no
`permissions` claim; editing it grants nothing until synced. The sync only adds,
so `controlPlane.getDescopeRbacDrift` reports only what Descope lacks. Tenant
admins compose custom roles from Tedix-defined permissions (`ALL_PERMISSIONS`)
but cannot mint permissions. `tedi` has an empty role (authority comes from the
tedi's capability profile and FGA); `owner` adds only `billing:manage` to `admin`; neither
carries platform authority.

Rules:

- `owner`/`admin` never carry Descope `Super User` or `Impersonate`.
- `platform:admin` is not a wildcard inside `withPermission()`. Human checks
  need the exact permission or a role that explicitly grants it; machine
  credentials need the exact declared scope.
- `withAuthorization(userAuthorization, machineScope)` routes human JWTs to
  RBAC and API keys, M2M, and tedi JWTs to scope checks. The human declaration
  cannot be empty; subject-bound endpoints (org bootstrap, invitation accept,
  "my memberships") declare `{ handlerOwnedUserAuthorization: "<reason>" }` and
  enforce the relationship in the handler.
- Platform-only procedures (`tedis.rebind`, `tedis.decommission`) apply both `AUTHZ.platformAdmin`
  and `assertPlatformAdminOrServiceBinding` (`apps/api/src/rpc/routers/tedis/rebind.ts`).
  `tedis.updateGovernance` is not one of them: it needs tedi write access and
  reaches only tedis in the caller's organization.
  `isPlatformPrincipal` (`packages/auth/src/types.ts`) accepts a user with the
  `platform-admin` role or scope, an API key or M2M token with `platform:admin`
  or `*`, or a tedi whose `context.tediScopes` include them.

## Service-to-service

- `apps/api`, `apps/mcp`, `apps/tedi`, and `apps/skill-runtime` export a named
  `InternalEntrypoint` for bindings. Their public `fetch` strips the
  service-binding marker (`stripServiceBindingMarker`), so `isServiceBinding`
  (`packages/worker-kit/src/request-auth.ts`) is false for any internet request.
  `apps/tedi-runtime` has no public ingress. `apps/gateway-auth` has none either:
  its `GatewayAuthEntrypoint` runs the API's grant and session checks for the MCP
  edge and answers no other path. Nothing is inferred from Host or IP.
- On the binding to `apps/api`, the MCP edge stamps `X-Tedix-Tedi-Id` and
  `X-Tedix-Tedi-Scopes` (resolved from `tedis.mcp_capability_profile`);
  `withAuth` hydrates `context.tediId` / `context.tediScopes` from them.
- `apps/skill-runtime` is internal-only: service binding or
  `PLATFORM_SERVICE_TOKEN`, no user JWTs, everything but `GET /health`
  authenticated.

## Tedi identity and authority

Tedis are Descope users: login `tedi:{slug}`, alias `{slug}@tedix.tech`, custom
attributes `tediId` and `entityType`. `createTediIdentity()`
(`packages/auth/src/tedi-identity.ts`) creates the user, a user-bound access key
(the organization's tenant, role `tedi`, 90-day expiry). App assignment grants
the FGA relations (`packages/auth/src/fga-app-access.ts`). Tedis can
sign into Tedix OS like humans when they hold the right roles and grants.

**Tedi runtime → API.** The runtime exchanges its access key for a JWT
(`packages/auth/src/access-key-exchange.ts`) carrying `tediId`,
`descopeUserId`, `entityType: "tedi"`, and runtime API scopes; `withTediAuth`
validates it.

- `descopeUserId` is required and never inferred from `sub`.
- `tenants` carries no roles, so `isPlatformAdmin()` is never true for a tedi.
  Platform authority comes only from `tedis.mcp_capability_profile` via
  `resolveTediScopes` (`packages/mcp-shared/src/auth/scopes.ts`): `platform_admin`
  includes `platform:admin`; `standard` gets domain `.read`/`.write`; `org_admin`
  gets admin/settings scopes without `platform:admin`. Change the profile, never
  a Descope role.
- `withAuth` never sets `context.user` for a tedi, so `user.sub`-keyed paths stay
  closed: `organizations.createOrganization` requires a human `ownerEmail` +
  `ownerUserId`, and `listOrganizations` never opens.
- The live capability profile gates the direct tedi-JWT path; the AIH M2M path enforces
  the client's stored scopes, synced from the profile and intersected with the
  app's `toolScopes` (`apps/api/src/lib/tedi-aih-client-sync.ts`).
  `mcpServer.syncScopes({ appId })` re-syncs an app; existing grants need fresh consent
  to gain scopes.

**Rotation.** A daily cron rotates keys older than 60 days under a per-tedi
lease, stores the new encrypted `DESCOPE_ACCESS_KEY` / `DESCOPE_ACCESS_KEY_ID`,
refreshes the runtime, then deactivates the old key (deferred if refresh cannot
be confirmed; the 90-day expiry still applies). The runtime also calls
`tedis.rotateAccessKey` when a key reaches its rotation deadline. That route takes
the same lease, so simultaneous calls mint one key and the others receive it; a
machine caller also receives a key stored in the last two minutes instead of a
new one. `tedis.repair` idempotently
reconciles the Descope user, alias, attributes, roles, and missing key secrets.

**Tedi → MCP resource server (AIH M2M).**

1. On assignment, `ensureTediAihClientForApp()` creates or reconciles a
   pre-registered AIH client for that exact app/server and stores its encrypted
   credentials in `tedi_secrets`.
2. On connect, `mcpCredentials.resolve` resolves the target (`*.mcp.*` app or
   `*.tedi.*` peer), checks org/tedi/Descope-user consistency, and checks FGA.
3. It exchanges the client credentials (`exchangeAihClientCredentials`) and
   returns a short-lived Bearer token, cached to 80% of its TTL.
4. App and peer tedi servers both require AIH credentials and fail closed
   without them. There is no tedi JWT fallback.

AIH client-credentials tokens carry the client/project `aud`; human OAuth grants
are bound to the exact MCP resource URL (RFC 8707). The edge logs one
`auth_audience` event per client-credentials token (`match`, `mismatch` or
`missing` against the resource URL; a mismatch also carries a bounded
`mismatchReason`, never the audience values). A client proven to send the URL can be
held to it per server: list it in `mcpConfig.m2mAudiencePolicy.enforce`
(matched on the client resolved from this server's registrations, not on the
token), bump `revision`, and its tokens without the URL get 401. After
migrating the resource's clients, set `mcpConfig.m2mAudiencePolicy.enforceAll`
to `true` and bump `revision` to require an exact audience for both AIH issuer
forms without a client allowlist. `auditRetiresAt` flags overdue audit events
during migration. AIH endpoints use
`DESCOPE_AIH_BASE_URL=https://api.descope.com` because Descope custom domains do
not proxy `/v1/apps/agentic/*`.

## FGA

Descope AuthZ with `user` and `app` types and `operator` / `observer`
relations, owned by `packages/auth/src/fga.ts`.
`apps.metadata.mcpConfig.assignmentConfig` declares the desired default
assignments (`packages/auth/src/app-assignment-policy.ts`); FGA holds the
materialized grants.

- Authorization gates use `management.fga` batch checks. Discovery queries
  (`management.authz`) throw on failure so an outage is never read as "no
  grants".
- `descopeAih.auditDrift` flags relations whose app no longer exists in Tedix.

AIH scopes decide whether a caller may reach a capability; FGA decides whether
it may act on a specific Tedix object. Handlers check scopes before dispatch and
FGA or attribute checks for object arguments inside. Do not create one OAuth
resource per domain object. When a downstream provider already enforces row or
document permissions, use the acting user's vaulted credential instead of
rebuilding them in FGA.

## Token Vault

Descope Connections and Token Vault own vendor OAuth tokens, PATs, and API keys.
Credentials are keyed by Connection id (`connectionProviderId` or
`config.auth.connectionId`) and stored at user, tenant, or explicit `hybrid`
scope. MCP tools fetch them at execution time and inject only the needed
upstream headers; tool config never stores secrets. In hybrid mode, owners
default user-first and other members tenant-first, so a personal grant never
silently becomes workspace authority; `credentialPreference: "user-first"` opts
in.

## MCP and AIH

- `apps/mcp` is the resource server; Descope AIH is the authorization server
  (DCR and CIMD — see [the CIMD decision](../../../decisions/tedi-client-oauth-cimd.md)).
- Descope policies filter scopes at issuance; the MCP edge enforces the issued
  scopes on every call. Scopes follow `mcp:<tool.name>`.
- AIH consent policies are authored in Descope, not by Tedix code. The scope
  setup steps live in `packages/api-contract/src/schemas/mcp-capability-scopes.ts`.
- The MCP handler (`apps/mcp/src/mcp/handler.ts`) overrides any `appId` or
  `tediId` argument with the caller's context, preventing cross-app or
  cross-tedi reads.

Consent-flow rules (`packages/auth/src/aih-mcp-server.ts`,
`apps/os/src/account/inbound-consent-page.tsx`):

1. Gate consent policies on `user.tenantIds CONTAINS "<tenantId>"`. A
   roles-only condition can evaluate against empty context and silently deny;
   roles may only narrow an already tenant-scoped rule.
2. Use the `inbound-apps-multi-org-consent` flow, the only consent flow. A
   `tenant` hint preselects that organization. Connect accepts one access token
   with 1–10 unique organization IDs in `tedixSelectedOrganizations`. On every
   request, `resolveHumanMcpSelection` checks the resource audience, client and
   consent revision and calls `verifyMultiOrgMcpGrant` (in `apps/gateway-auth`) to re-verify the selected
   organizations and granted scopes. The selection is not a tenant roles map.
   Single-organization resources require exactly one selection matching `dct`
   and the resource tenant; Connect enables `multiOrganization` explicitly.
   Descope skips the consent screen when a person signs the same client in
   again and the existing provider consent already covers the requested
   scopes (for example a second Claude Code server entry). That token has
   `dci` but neither `tedixConsentRevision` nor `tedixSelectedOrganizations`.
   The edge then sends `inheritExistingGrant: true`, and the API judges the
   token against the person's newest live grant for that exact user, resource
   and client, with the same provider-consent, scope-ceiling, membership and
   inbound-policy checks. A token with only one of the two claims stays
   `token_claims_invalid`. Connect never inherits an ended or idle-expired
   sign-in. Instead the API deletes the token's provider consent (`dci`) when
   no live grant or unexpired staged consent of that person uses its inbound
   app, and refuses with `provider_consent_missing`. The edge answers 401
   `invalid_token`, so the client signs in again and the consent screen
   asks for organizations. A consent already gone or still in use is kept,
   and the refusal is `grant_missing`.
   Ending a sign-in (revoke, admin revoke, disable or installation revoke)
   applies the same release, so the first sign-in after ending the last one
   already shows the consent screen. Provider consent is never deleted while
   another live sign-in of that app depends on it.
3. The consent page (`/oauth/consent` in Tedix OS) embeds the Descope flow and
   replaces only the consent screens. A sign-in inside that flow creates no
   Descope session until the flow finishes, so a browser with no Descope
   session first signs in on the page with a Descope email code
   (`otp.signIn.email`, existing users only). Descope then sets its session
   cookie on the auth host, and the flow starts already signed in. An account
   with a password, such as a marketplace reviewer's, chooses "Sign in with a
   password" instead: the page runs the `sign-up-or-in` flow, whose reviewer
   password screen keeps Descope's identity and membership check, and that
   flow's session carries consent. Descope rejects the password API directly
   (`E061001`), and any route other than the password returns to the email
   code. A return
   from an external provider (`descope-login-flow`) or an `error` goes
   straight to the flow. The page needs no Tedix OS session: it calls
   `directory.listMyWorkspaces` and `organizations.stageMultiOrgMcpConsent`
   with that Descope session JWT as a bearer and sends no cookies. The OS Worker accepts that bearer on the
   launcher for only those two paths (plus
   `organizations.getMcpConsentOptions` and `members.acceptInvitation`); every other `/api` path still needs the product
   cookie. The person always picks organizations; a `tenant` hint only
   preselects one. `hardenDescopeMcpServerRegistration` forces
   `skipConsentScreen: false`, because the consent screen records the
   organization choice that `tedixSelectedOrganizations` carries; the drift audit
   reports `mcp_server_skips_consent_screen`. On an expired refresh family
   (`E064006`) the page explains that nothing was granted and replays the
   original authorization request.
4. CLI access tokens use a current-tenant JWT template: `dct` plus that tenant's
   roles and permissions, no multi-tenant `tenants` map.

Agents can verify this flow live without a person: see
[Headless Connect sign-in check](connect-signin-check.md).

## CLI OAuth lifecycle

Each stage of a `tedix login` grant has one owner. Code-owned settings are
rewritten on every registration or reconcile. Console-owned settings exist only
in Descope; `descopeAih.auditDrift` (`apps/api/src/services/descope-aih-drift.ts`)
is their reproducible record, so read it before and after changing them.

| Stage                 | Owner   | Source of truth and check                                                                                                                                                                                                     |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client identity       | Code    | CIMD document `TEDIX_CLI_CLIENT_METADATA` (`apps/os/src/oauth-client-metadata.ts`), served at `TEDIX_CLI_OAUTH_CLIENT_ID`: public, PKCE, no secret, one exact HTTPS redirect relayed to the state-bound loopback listener     |
| Resource registration | Code    | `hardenDescopeMcpServerRegistration` (`packages/auth/src/aih-mcp-server.ts`) sets the consent flow, DCR without default scopes and the CIMD domain policies. Audit codes `mcp_server_*`                                       |
| Consent and claims    | Console | Tenant-gated consent policies, the current-tenant JWT template and the step-up flow (rules above; scope steps in `mcp-capability-scopes.ts`)                                                                                  |
| Token lifetimes       | Console | Resource `sessionSettings` and audit fields `sessionSettingsEnabled` / `sessionLifetimes`. Disabled resource settings inherit project defaults; record those separately in the private ops runbook.                           |
| Login                 | CLI     | Protected-resource discovery, scope narrowed by profile before consent, PKCE, one grant per organization, saved per workspace in `~/.tedix/credentials.json`                                                                  |
| Renewal               | CLI     | `refreshStoredSession` (`packages/cli/src/stored-session-refresh.ts`): 120 seconds before expiry, under the workspace lock, repeating the exact granted scope; a wider scope, resource, tenant or organization set is refused |
| Logout                | CLI     | `logoutWorkspace` (`packages/cli/src/oauth-revoke.ts`) revokes the refresh token at the `revocation_endpoint` recorded at login (RFC 7009), then removes the local login                                                      |

Organization gateway MCP Server entries should share the project session
configuration. Custom settings alone are not drift and need no exception record:
Descope groups JWT templates and token lifetimes under the same switch. Before
changing it, compare the actual templates and issued user and machine tokens;
a template's name does not establish its claims or compatibility.

An app can declare its expected provider settings in
`metadata.mcpConfig.sessionSettings`, including an explicit `enabled` boolean.
The drift audit compares that declaration's fields and provider units with the
matching MCP Server entry and reports differences as
`mcp_server_session_settings_drift`. Without a declaration, settings are recorded
as observations, not judged against an invented policy. With `enabled: false`,
only inheritance is checked: retained override values are not effective settings.
The audit never changes provider settings. Registration forwards supplied settings;
reconciliation preserves them.

Private ops runbook reference: to restore inheritance, open the **MCP Server
entry → Session Management → According to project settings** in Descope; changing
**Project settings** does not disable an entry's custom override. Keep the
shared defaults in the private ops runbook, then check the next audit. Existing
clients and grants can retain their own settings; verify freshly issued tokens
and live access rather than treating the server configuration as issuance proof.

A console change is complete when the next audit shows it. A wildcard (`*`) CIMD
domain policy is never written by Tedix and survives reconciliation, so the
audit reports it as `mcp_server_cimd_wildcard_domain`; remove it in Descope.
Changing the CIMD URL changes the client identity, and stored logins keep
presenting the old `client_id` when they renew.

Logout attempts revocation only at the recorded HTTPS endpoint, with a five-second
timeout and no redirects. A failed or unsupported revocation removes the local
login with a warning; the earlier grant may remain valid. A busy renewal lock
keeps credentials and asks the caller to retry. Replacing a workspace login does
not revoke its earlier grant. End remaining grants in Descope through an
authorized operator. Already-issued access tokens may remain usable until expiry
even after successful refresh-token revocation; see
[RFC 7009](https://www.rfc-editor.org/rfc/rfc7009#section-5).

### Rotations

| Credential               | Rotates                                               | Failure and recovery                                                                                       |
| ------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| CLI refresh token        | Every renewal (Descope)                               | Reusing a superseded token invalidates the family (`E064006`); the CLI marks it and `tedix login` recovers |
| Tedi access key          | Daily cron (over 60 days) or runtime at its deadline  | The cron deactivates the old key only after runtime refresh; 90-day expiry still applies                   |
| Tedi AIH client secret   | When a scope change deletes and recreates the client  | The caller must re-persist the new credentials in `tedi_secrets`                                           |
| Organization API key     | On demand, step-up required                           | Old hash stays valid for 24 hours                                                                          |
| External-agent MCP token | Each issuance; a leased-path Descope client is reused | Leased path: a busy lease returns 409 and the CLI retries                                                  |
| Browser product session  | `apps/session-broker`, the only refresh owner         | See [Browser sessions](#browser-sessions)                                                                  |

## Security properties

**Step-up.** Organization deletion, `organizations.rotateApiKey`,
`tedis.rotateAccessKey`, and approving or revoking a redacted artifact release
require a session token carrying Descope's `su: true`
claim (`requireStepUp`, `apps/api/src/rpc/step-up.ts`). The client must run the
flow and send that exact token; an ordinary refreshed token lacks the claim.
Freshness is Descope's step-up token timeout, not re-derived from `iat`.
Rotation is gated because it hands the caller a working credential that outlives
a hijacked session. `useStepUpAuth` (`apps/os/src/lib/step-up-auth.ts`) fails
closed. Only interactive user JWTs are subject to step-up; machine credentials
are gated at issuance. Site archive/deprovision and app deletion use exact-name
confirmation instead.

**Content Security Policy.** Surfaces embedding a Descope flow use the nonce CSP
from `descopeFlowContentSecurityPolicy` (`packages/auth/src/descope-csp.ts`);
the CMS studio keeps a local copy. Deliberate looseness: `static.descope.com`
and `cdn.jsdelivr.net` stay in `script-src` (later flow screens load them); no
`form-action` (SAML POST binding); `style-src 'unsafe-inline'` (Descope injects
styles); OS `img-src https:` (avatars and logos come from unknown origins).
Tedix OS runs Zod in jitless mode (`apps/os/src/lib/zod-jitless.ts`) so it never
probes `new Function`. The Cloudflare Web Analytics beacon is an explicit
per-surface extra.

**Cookies.** OS mounts one `TedixDescopeProvider` with `persistTokens={false}`
and `autoRefresh={false}`; Descope SDK cookie-domain options are never passed.
`getParentCookieDomain` (`packages/auth/src/web.ts`) is only for server-issued
cookies.

**Audit webhook.** `apps/api/src/webhooks/descope-audit.ts` verifies the
raw-body HMAC, validates batches (≤ 100 events), and persists before returning 200. Failures return 503; deterministic ids with `ON CONFLICT DO NOTHING` make
redelivery safe. Events without a resolvable organization are skipped; this is
a tenant archive, not a complete project archive. Descope treats 2xx as final. Deduplication is by id, not a timestamp window:
dropping a late but genuine batch would lose audit evidence permanently.

**Agent audit.** MCP `tool_call`, `prompt_get`, and Code Mode `code_exec`
records carry the actor, tedi, subject user, OAuth client, delegation mode,
skill run, and trace id. They record what context was used; they are not an
authorization source.

## withAuth order

`withAuth` order (`apps/api/src/rpc/orpc-forwarded-identity.ts`): service binding → external-agent
workload-exchange marker (only `authorizeWorkloadSession` / `issueMcpCredential`) → forwarded
MCP user → external-agent identity → user JWT → M2M JWT → tedi JWT → API key.
The service-binding branch short-circuits first and hydrates `tediId`,
`tediScopes`, and `descopeUserId` (from `X-Tedix-Acting-User`, an identity hint,
not a grant).

## CMS (Emdash) tool calls

Emdash's MCP endpoint accepts only its own `ec_pat_*` / `ec_oat_*` tokens and
rejects JWTs and cookies. The CMS studio therefore proxies tool calls to Emdash's
REST API (`/_emdash/api/*`) with `Cookie: DS=<forwarded JWT>` and
`X-EmDash-Request: 1` over the `CMS_DISPATCH` service binding, where Emdash's
external-auth hook validates the Descope JWT. This stores no credentials and
follows the user's session. Stored PATs were rejected (unencrypted, user-bound,
no `client_credentials`), and AIH cannot front Emdash's per-tenant OAuth
servers. If Emdash delegates unknown bearer formats to external auth, this can
become a direct MCP proxy. See [CMS](../emdash/cms.md).

## Embedded provider host delegation

A provider host may pass a short-lived JWT through
`createEmbeddedProviderSession.hostDelegation`. The signed gateway session binds
it to the installation and host; the runtime carries it in private per-call MCP
metadata, never model arguments. `resolveEmbeddedHostDelegation` (service
binding only) revalidates session, installation, tedi, tenant, source app,
callable, and `mcpConfig.embeddedHostDelegation.audience` before MCP forwards it
as `X-Tedix-Host-Delegation`. The provider verifies its own JWT; Tedix never
holds the provider signing key. Code:
`apps/api/src/rpc/routers/tedis/embedded-host-delegation.ts`,
`apps/mcp/src/mcp/embedded-host-delegation.ts`,
`packages/mcp-client-core/src/client-manager.ts`.

Policy: only the embedded session may borrow the provider's credential. A
delegated tedi, Home run, or CLI identity in the customer organization cannot,
because it has no signed host user to forward. The provider's own organization
keeps its ordinary credential path. Aggregated tools carry
`_sourceEmbeddedHostDelegation` (the provider organization), and
`toolRequiresEmbeddedSession` decides the rule in one place:

- `discover.describe` marks such rows `requiresEmbeddedSession: true` for the
  caller. The delegation preflight in
  `apps/tedi-runtime/src/delegation-preflight.ts` refuses them before any model
  round runs and tells Home to send the person to the embedded assistant.
- External transport returns a 403 with that same explanation before any
  credential lookup. Without it, the caller would get a misleading
  "Connection credential not found".

## Accepting an invitation

An invitation is a pending `organization_members` row that only its email
identifies. The `/invite` link accepts it through `members.acceptInvitation`.
Tedix sends the invitation email itself from `SHARE_EMAIL_FROM`, naming the
organization, the sender and the role; Descope only issues the one-time link in
it. After joining, the page opens that organization through the launcher's
checked `returnTo`. A browser signed in to Tedix as someone else is asked to
sign out first, because its session is never replaced by the emailed link.
Someone who signs in at `/login` instead is matched by
`organizations.getMyOrganization`: once Descope reports the address as verified,
every pending invitation for it becomes that person's membership with the
invited role. An organization the person already belongs to keeps the existing
membership and role, and its leftover invitation is removed.

## Membership reconciliation

Tedix is authoritative for organization membership. An invitation or role update
can persist in Tedix before its Descope synchronization fails. Admins and owners
can inspect this through the contract-backed RPC
`members.getMembershipReconciliation({ organizationId })`. It reports missing
Descope associations, Descope-only users, associations for inactive Tedix members,
role mismatches, and ambiguous invitation identities. Both inventories are
paged; missing configuration, provider errors, incomplete results, or the
10,000-row scan bound fail closed. Tedi identities are excluded.

Repair one target with `members.repairMembership`:

```typescript
await client.members.repairMembership({
	organizationId,
	action: "restore_descope",
	targetId: memberId,
	reason: "Retry the failed invitation synchronization",
	confirm: true,
});
```

`restore_descope` uses a Tedix member ID and restores the association and exact
tenant roles. `remove_descope` uses a Descope user ID and removes only that
tenant association when Tedix has no enabled membership. Both require
`team:manage`, the appropriate machine scope (`team:read` for comparison,
`team:write` for repair), and admin/owner authority within the selected
organization. Target role hierarchy still applies; unknown provider roles and
ambiguous identities require operator review.

Repairs reread both systems rather than trusting a client-supplied difference.
They do not create or activate Tedix members, create provider identities, send
invitations, change waitlist approval, or alter other tenants. A missing provider
identity must go through the invitation flow. Pending invitations remain
pending even when their existing provider identity is associated successfully.

The audit trail records `member.reconciliation.requested` before the first
external write, then `verified` after provider readback or `failed` if mutation
or verification fails. Entries share a repair ID, actor, reason, tenant, target,
and observed divergence. An intent audit failure prevents mutation. External
writes and audit events are not one transaction: a failed verification or outcome
audit can follow a successful provider change. Refresh before retrying; a
partially restored association remains visible as a role mismatch. Concurrent
membership changes are not locked across systems, and these checks do not
claim to refresh already-issued sessions.
