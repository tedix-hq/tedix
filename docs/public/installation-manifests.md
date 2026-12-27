---
sidebar:
  order: 140
title: "Installation manifests"
topic: "Getting started"
resource_type: guide
description: "Declare and certify a secret-free Tedix installation before provisioning begins."
summary: "Public reference for the versioned Tedix installation manifest"
read_when:
  - Describing a Cloudflare-native Tedix installation
  - Building installation preflight or provisioning tooling
visibility: public
---

# Installation manifests

> Self-hosting is experimental; see [Release status](./release-status.md).

`@tedix/installation-manifest` helps you check an installation plan before creating Cloudflare resources. Start by listing the organization, its Cloudflare account and domains, the services it needs, and its setup requirements. The manifest also records lifecycle needs and safe setup inputs.

The manifest contains secret names only. Credentials remain in the operator's
secret provider and are injected after preflight. Runtime entitlements are
independent from optional billing settlement metadata.

`billingSettlement` is explicit deployment policy. An omitted block generates
`TEDIX_BILLING_SETTLEMENT_MODE=disabled`; configured `external` or `managed`
mode is emitted unchanged. Disabled and external overlays do not require Stripe
secrets. Managed Stripe settlement fails overlay generation unless the live and
test API-key and webhook-secret names are declared. The overlay also projects
the manifest's entitlement grants through the non-secret
`TEDIX_RUNTIME_ENTITLEMENT_GRANTS` JSON variable.

Managed settlement finds every Stripe price by lookup key; no Stripe product
or price id is stored in the installation. The Stripe account (live or test,
matching `TEDIX_STRIPE_MODE`) needs an active EUR price for each plan the
catalog sells, one per billing interval. Plan lookup keys carry the catalog
version recorded on the plan row (`metadata.stripeCatalogVersion`), which the
operator catalog apply writes; public seeds mark only their example catalog.
Two keys are fixed public contract and do not vary with the catalog:

- pay-as-you-go credits (metered, EUR 0.01 per credit):
  `tedix_credits_payg_eur_v1`;
- one-time credit packs: `tedix_credits_<credits>_eur_v1` for each pack size
  the catalog offers (for example `tedix_credits_1000_eur_v1`).

The reconciler requires an operator-owned JSON catalog: run
`apps/api/scripts/billing/reconcile-stripe.ts --catalog /private/billing.json`
to audit, adding `--apply` only when you intend to create or reconcile provider
resources. Prices it creates exclude tax, so Stripe Tax adds VAT on top where it
applies. `STRIPE_BILLING_CATALOG_FILE` can supply the path instead. Missing or
invalid configuration fails before provider access; no commercial catalog is
bundled. Keep managed prices and product names in private operations or export
them from your billing configuration. The strict schema lives in
`apps/api/scripts/billing/stripe-catalog.ts`; the catalog's versions and lookup
keys must match the installation's runtime billing contract. Moving the catalog
does not change existing products, prices, or subscriptions.

The pay-as-you-go price is metered only for organizations whose owner or admin
has turned pay-as-you-go on with a monthly cap; see
[Usage limits and pay-as-you-go](./self-hosted-boundary.md#usage-limits-and-pay-as-you-go).

`fleetAuthority.mode` is also required and is emitted as
`TEDIX_FLEET_AUTHORITY_MODE`. The sanitized developer/OSS manifest uses
`disabled` and requires no Stripe secret names. `co-located` requires the
worker's `CORE_HYPERDRIVE` binding. No other mode is accepted.

Installation authority is also distinct from tenant and fleet authority.
Runtime entitlements stay in `tenant-product`; bootstrap, upgrade, backup,
restore, and installation-owner health are `installation-operations`; Stripe,
provider settlement, reconciliation, global catalog promotion, and
cross-installation administration are `fleet-commercial` (see
[Cloudflare architecture](./cloudflare-architecture.md#authority-boundaries)). An installation
manifest may supply coordinates for enabled planes; it does not merge their
authority or make commercial settlement a prerequisite for tenant entitlement
enforcement.

## Certification

Import `parseInstallationManifest` or `certifyInstallationManifest` from
`@tedix/installation-manifest/schema`. A document marked `certified` is rejected
when it has unresolved coordinates, unavailable required capabilities, a
profile/access-plan mismatch, missing required entitlements, or an unready
required provider. Issues are sorted deterministically for CI and automation.

The execution policy is fixed to `fail-before-mutation`: provisioning tools must
validate and certify the complete manifest before creating or changing any
resource. The package also exposes deterministic JSON Schema generation for
systems that do not execute TypeScript.

Use `@tedix/installation-manifest/developer-example` as a sanitized reference.
It uses example-only coordinates and contains no production installation IDs or
secret values. It is intentionally `uncertified` at the `schema-valid` level;
schema evidence is not clean-account or installation-ready certification.

## Account capability preflight

Import `preflightCloudflareAccount` from
`@tedix/installation-manifest/preflight` to verify a live Cloudflare account
before provisioning. The preflight is strictly read-only: it issues only GET
requests, and callers must refuse to provision when the returned
`mutationAllowed` is false. It checks that every declared account is reachable
with the supplied token, that each account exposes every product capability the
declared resources need (D1, R2, KV, Durable Objects, Workflows, Queues,
Workers, Browser Rendering, Workers AI, Vectorize, Hyperdrive, Containers,
assets), and that every declared zone exists, contains its declared hostname,
and belongs to its declared account.

Every manifest resource kind maps to exactly one probe, so a required
dependency is never silently skipped. Unresolved account or zone
coordinates fail the preflight without any network call. Optional-resource
capabilities that are missing are recorded but do not block.

For a disposable-account certification, set `freshAccount: true` on the target
account. The same read-only preflight then verifies that Worker scripts and
every declared resource inventory with a Cloudflare list endpoint are empty. A
non-empty inventory fails before provisioning, so a used account cannot pass
as a fresh one.

Run `bunx wrangler login` once using your own Cloudflare account. Then
`bun run --cwd packages/installation-manifest preflight --manifest <path>`
(`--json` for machine output) runs the same read-only check and exits non-zero
when a required capability is missing. The CLI reuses Wrangler authentication
through its supported `auth token --json` command; Tedix does not read
Wrangler's private credential files or store a second copy. An explicit
`CLOUDFLARE_API_TOKEN` takes precedence for automation. Global API key/email
authentication is not supported by these bearer-token installation tools.
The manifest, not the login, selects the target account. `--help` needs no
credentials and does not make network calls.

## Identity-provider readiness

An interactive Tedix OS also needs an operator-owned Descope project.
While evaluating, use a dedicated non-production project instead of
reusing a shared production identity project. This keeps test users, approved
origins, flows, keys, and later cleanup inside the installation being tested.

For interactive provisioning, declare `OS_URL`, `SESSION_BROKER_URL`,
`DESCOPE_BASE_URL`, and `DESCOPE_PROJECT_ID` in the manifest's OS Worker `vars`.
Declare one session-broker Worker (`apps/session-broker`) with those same four
values. `DESCOPE_BASE_URL` and `SESSION_BROKER_URL` must name the same auth
origin, distinct from `OS_URL`: Descope's bootstrap cookie and the broker's
refresh rotation share that host. URLs must be canonical HTTPS origins with no
ports, credentials, paths, queries, fragments, or trailing slash. Interactive
apply refuses missing, malformed, split, or ambiguous targets before provider
or Cloudflare requests.

Create a temporary, project-scoped management key with read access to project
configuration. `provision --apply` needs only `DESCOPE_MANAGEMENT_KEY` from the
environment for identity checks; the manifest supplies the target. For a
standalone diagnostic independent of provisioning, run:

```bash
DESCOPE_PROJECT_ID=your-project-id \
DESCOPE_MANAGEMENT_KEY=temporary-project-key \
TEDIX_OS_URL=https://os.example.workers.dev \
bun run --cwd packages/installation-manifest identity:preflight
```

The report lists the supplied OS hostname and its expected login URL:

| Surface  | Approved Web Domain      | Redirect URL                           |
| -------- | ------------------------ | -------------------------------------- |
| Tedix OS | `os.example.workers.dev` | `https://os.example.workers.dev/login` |

Approved Web Domains contain hostnames only — no scheme, path, or trailing
slash. The preflight checks the project's OIDC issuer, verifies the management
key by exporting project configuration, confirms every exact hostname, and
checks that the `sign-up-or-in` flow exists and is enabled. It also verifies
that the project-level `owner`, `admin`, `member`, and `viewer` roles grant
`tedis:read`, which an authenticated Tedix OS needs to load its workspace. Descope
exposes project export as an HTTP `POST`, but it is a read operation: Tedix does
not call project import, update, or key-management endpoints. Revoke the
temporary key after validation; treat diagnostic output as potentially
sensitive.

For a manifest that requires Descope plus Tedix OS, `provision --apply`
requires a passing identity report before the Cloudflare account preflight and
before any resource mutation. Plan mode remains read-only and does not require
identity credentials.

This is a configuration check, not deployed authentication certification. It
does not verify redirect registration, execute the login flow, or exercise
broker callbacks, cookies, tenant selection, session renewal, or logout.
Provisioning checks the manifest OS worker's declared configuration, not
deployed routes or browser build settings. Those must still agree with it.

The OS and broker runtime consume those exact installation origins. The
browser build must receive the same values through its Wrangler overlay or
`TEDIX_BUILD_OS_URL` and `TEDIX_BUILD_SESSION_BROKER_URL`. The OS Worker serves
the exact launcher host; it does not infer tenant subdomains from a
`workers.dev` hostname. A passing provider report and source-level host tests
still do not prove independent login, tenant selection, session renewal, or
logout. Those need an operator-owned Descope custom auth domain, deployed
Workers, and live browser proof on the installation's endpoints. `workersDev`
controls Worker exposure only; it is not an authentication setup switch.

## Deployment profiles

`@tedix/installation-manifest/profiles` defines what each supported profile —
`developer`, `smb`, `enterprise` — must declare before it can be certified
`profile-ready`. Requirements are additive: SMB includes developer plus an
operator UI surface (Tedix OS), a required queue, and lifecycle
backup; enterprise includes SMB plus required browser capability and
workstation containers, and a mandatory restore test. Every profile requires
the identity provider prerequisite and lifecycle export — customer-owned data
contracts are part of the product promise, not an upsell.

`certifyProfileReadiness(manifest)` checks a manifest against its declared
profile and returns deterministic, sorted issues; this is what the
`profile-ready` certification level means before any live-account proof. The
sanitized developer example passes for `developer` and reports exactly the
missing surfaces and requirement upgrades when re-declared as a higher
profile.

## Resource provisioning

Import `provisionCloudflareResources` from
`@tedix/installation-manifest/provision` to materialize the manifest's
account-level resources. It runs the capability preflight first and refuses to
act when that fails, honoring `fail-before-mutation`. The default `plan` mode
stays strictly read-only and reports the action an apply run would take per
resource; `apply` creates missing resources idempotently and adopts existing
ones instead of recreating them, resolving unresolved coordinates from the
created ids.

Every resource kind has exactly one provisioning path:
D1, R2, KV, Queues, and Vectorize are API-creatable; Durable Objects,
Workflows, services, assets, and containers are deploy-owned (materialized by
deploying the declaring Workers, reported but untouched); Browser Rendering
and Workers AI are account capabilities proven by the preflight; Hyperdrive
requires operator-held origin credentials and is only verified.

`executeD1Statements` runs ordered SQL against a provisioned D1 database over
the REST API, stopping at the first failure — the sanctioned path for
migrations and sanitized seed data, whose SQL always comes from the caller's
tracked files, never from this package. `bootstrapPlan` derives the sanitized
seed profile, secret-free bootstrap inputs, and target D1 resources from the
manifest.

`bun run --cwd packages/installation-manifest provision --manifest <path>`
uses the same Wrangler login or explicit API token and prints the plan;
mutation requires the explicit `--apply` flag, and `--json` emits the
machine-readable report. Interactive apply reads only `DESCOPE_MANAGEMENT_KEY`
for the identity check above. Target settings come only from the manifest.
Provisioning creates resources, not a complete running installation; it does
not deploy Workers or replace the remaining bootstrap and identity setup.

## Defaults stored in the core database

Before enabling agent-turn triage, setting up Work apps for new organizations,
or starting local runners, an installation administrator must publish these
defaults in the core database's `policy_packs`:

| Slug                  | Definition field    | Public validator                                                                 |
| --------------------- | ------------------- | -------------------------------------------------------------------------------- |
| `agent-turn-defaults` | `agentTurnDefaults` | `AgentTurnDefaultsSchema` from `@tedix/api-contract/schemas/agent-turn-defaults` |
| `work-onboarding`     | `workOnboarding`    | `WorkOnboardingSchema` from `@tedix/api-contract/schemas/work-onboarding`        |
| `runner-rules`        | `runnerRules`       | `RunnerRulesSchema` from `@tedix/api-contract/schemas/runner-rules`              |

`runner-rules` holds the rules every local runner in every organization gives a
run before its first turn. Runners read it before each start and admit no Work
while it is missing or invalid, so Tedix refuses to archive it; publish a new
version to change the text. An organization adds its own rules in a skill and
names it with `tedix runner serve --rules <skill>`; that skill is optional and is
added after the shared rules.

Each publication needs `scope: "system"`, `organizationId: null` (no tenant
owner), `target: "shared"`, `status: "active"`, and valid `publishedAt` and
`publishedBy` fields. Validate the complete definition before publishing. Work
onboarding currently requires `definition.requirements: null`.

Tedix checks the highest version and its publication details on each operation.
A missing, invalid, unpublished, or inactive head does not restore an older
version or compiled defaults. Without valid configuration, triage cannot
auto-answer questions and new Work app installation cannot proceed.

Keep your chosen values in your installation's own configuration repository.
Publishing defaults does not overwrite existing user policies, organization
career ladders, or installed Work apps and their pinned blueprint copies.
The leaderboard reads stored reply-drafting progress from the
`reply_drafting` activity's `rubric.careerLadder` and `rubric.initialRole`.
An organization's own activity takes precedence; its retired or invalid latest
revision does not fall back to the installation activity.

## Backup, restore, and upgrade

`@tedix/installation-manifest/lifecycle` implements the manifest's lifecycle
promises against a live account: `exportD1Database` (the polling export
protocol, returning the SQL dump), `restoreD1Database` (statement-split
restore through the same caller-supplied-SQL path the bootstrap uses),
`verifyD1Restore` (per-table row-count diff enumerated from the source
schema, so a missing table fails instead of narrowing the check),
`r2BackupRoundtrip` (write → copy under a backup prefix → byte-compare), and
`applyD1Upgrade` (migration statements plus a schema verification against a
restored database — recovery must accept the next upgrade, not just serve
reads).

## Wrangler overlays

Each worker declares a workspace-relative authored `sourceConfig` and its
installation-specific non-secret `vars`. Import `createWranglerOverlay` from
`@tedix/installation-manifest/wrangler-overlay` to combine that manifest with
the authored Wrangler JSONC for one worker and installation environment.

`workersDev` is an explicit per-worker installation decision. The overlay
discards an authored `workers_dev` setting and uses the manifest value, so a
fresh-account rehearsal can intentionally expose a worker at its account's
`<subdomain>.workers.dev` hostname without requiring a DNS zone. Set it to
`false` for a custom-domain-only worker.

The generator strips authored `env` branches and all source account, worker,
route, var, secret, binding, and resource coordinates before applying the
manifest. It preserves non-coordinate runtime structure, including `main`,
compatibility flags, observability, placement, triggers, and Durable Object
migrations. Output is deterministic Wrangler-compatible JSON; required secret
names are returned separately and secret values are never emitted.

Preview mode permits an uncertified schema-valid manifest but rejects unresolved
coordinates. Deploy mode requires a successfully certified manifest at
`installation-ready` or `operational`. The tracked
`wrangler.oss-example.json` files in `apps/api`, `apps/workspace-do`, `apps/mcp`,
and `apps/os`, and their matching `.secrets.json` lists of secret names, are
regenerated with `bun run installation-manifest:overlay`. Add `--check` to
check them without writing. These use the expanded sanitized manifest at
`@tedix/installation-manifest/workspace-example`; the smaller
`developer-example` remains a resource-kind reference.

### Gateway sign-in checks

Deploy `apps/gateway-auth` as a separate Worker, before `apps/mcp`. It runs the
MCP gateway's grant and session checks, so they do not wait for the API to
start. The gateway reaches it through the `GATEWAY_AUTH` binding
(`GatewayAuthEntrypoint`); without it every signed-in gateway call is refused.
Give it the same core Postgres and the same three Descope settings as the API:
`DESCOPE_PROJECT_ID`, `DESCOPE_BASE_URL` and `DESCOPE_MANAGEMENT_KEY`.

### Workspace storage

Deploy `apps/workspace-do` as a separate Worker. It stores each workspace's
documents, sheets, presentations, and chat in a SQLite Durable Object, with
document bodies in R2. D1 is still needed for shared records such as Work and
apps. An API deployment alone does not provide workspace storage.

The workspace example declares these connections using the existing manifest
schema; no new resource kind is needed:

| Worker    | Binding                              | Target                                        |
| --------- | ------------------------------------ | --------------------------------------------- |
| API, MCP  | `WORKSPACE_RUNTIME`                  | Workspace Worker's `InternalEntrypoint`       |
| OS        | `WORKSPACE`                          | `WorkspaceDO` in the Workspace Worker         |
| Workspace | `WORKSPACE`                          | Its own SQLite `WorkspaceDO` class            |
| Workspace | `TEDI_AGENT`                         | `AgentTediDO` in `apps/tedi-runtime`          |
| Workspace | `CORE_HYPERDRIVE`, `R2_BUCKET`, `AI` | Core Postgres, document R2 bucket, Workers AI |
| Workspace | `MCP_SERVICE`                        | Installation MCP Worker (default entrypoint)  |

Use the same workspace Worker name for its manifest `scriptName`, the
`workspace-service` resource, and the `workspace-state` resource. The overlay
keeps the authored `v1` migration with `new_sqlite_classes: ["WorkspaceDO"]`
and the `LOADER` Worker Loader binding. Do not remove or rename that migration
on an existing installation. `DO_JURISDICTION` is a Worker variable: the example
uses an empty string, meaning no jurisdiction restriction. Choose it before
creating workspace objects and keep it consistent on later deployments.

For an existing installation:

1. Back up the installation. Provision its D1 and R2 resources, and have the
   tedi runtime and MCP service targets deployed under your chosen names.
2. Generate your private workspace overlay, inject the secret values listed
   separately, and deploy the workspace Worker with its SQLite migration.
   Keep its public routes and `workersDev` disabled; callers use service bindings.
3. Deploy API and MCP with `WORKSPACE_RUNTIME` pointing at that Worker, and OS
   with `WORKSPACE` pointing at its `WorkspaceDO` class. Set
   `WORKSPACE_JURISDICTION` on OS to the workspace Worker's `DO_JURISDICTION`
   value. If they differ, chats open empty. Do not set `DO_JURISDICTION` on
   API or OS: people would then edit in a different live room from the one that
   gets the "file saved" notices, and open files would stop updating.
   Configure model access separately for chat; adding storage does not
   configure an AI Gateway or choose models.
4. Verify document reads, saves, and workspace chat against your deployed
   installation before admitting users. Each workspace's storage is set up
   when the workspace is created; there is no import from older storage.

For a new installation, establish the service targets before applying the final
bindings. MCP calls workspace storage and workspace storage calls MCP; the
resource provisioner does not deploy Workers or resolve that deployment cycle.
These examples describe storage connections, not a complete clean-account
installer or live installation proof.

Two limits remain in the manifest tools. R2 resources accept only `bucketName`
in addition to their common fields (`packages/installation-manifest/src/schema.ts`);
the R2 overlay emits only `binding` and `bucket_name`
(`packages/installation-manifest/src/wrangler-overlay.ts`). It cannot express
the EU R2 `jurisdiction` used by `apps/workspace-do/wrangler.jsonc`. Do not use
this generated overlay for an EU R2 installation: `DO_JURISDICTION=eu` selects
Durable Objects only and does not fix the bucket binding. Also, the manifest
has no Analytics Engine resource kind; the generator strips
`analytics_engine_datasets`, including MCP's optional analytics bindings.
These examples omit that telemetry. EU R2 deployment still needs manifest
support for the bucket jurisdiction before its overlay can be used.

These generated files are sanitized examples, not deployment or clean-account
certification. Managed production coordinates are never published: every
checked-in Worker config file (`cloudflare.config.ts`, or `wrangler.jsonc` for
apps/api, apps/workspace-do, apps/tedi-runtime,
apps/tedi-workstation-runtime and packages/db) is an example with placeholders
instead of account, zone, or resource identifiers, and the private operations
repository holds the live configuration. See
[Release status](./release-status.md).
