---
title: "Organization data residency"
description: "Organization data residency"
summary: "The organization model-egress residency policy, its provider catalog, and what it does not cover"
read_when:
  - Changing data residency or provider region enforcement
  - Auditing model routing for regional data processing
---

# Organization data residency

An organization can require that its model calls are processed in the EU. The
setting controls **model egress only**. It does not migrate storage, change
bindings, move identity or connected tools, or certify end-to-end EU
residency, and product wording must say so. An EU storage resource does not
make inference, TLS, Worker execution, gateway logs or connected providers
regional. The private operator runbook owns installation inventory, provider
attestation and migration steps.

## Policy

`organization_residency_policies` holds one row per organization: `mode`
(`unrestricted` or `eu`), a positive `revision`, `updated_at` and `updated_by`.
A missing row means unrestricted.

Owners and admins read `organizations.getDataResidency` and update with
`organizations.setDataResidency({ mode, expectedRevision })` in their selected
organization; revision zero means no row yet. The update is a conditional
revision check in one batch with its audit receipt. Tenant administrators
cannot make geography claims:
`organizations.publishResidencyProviderVersion` and
`organizations.listResidencyProviderCatalog` need platform authority, so a
tenant never writes its own residency evidence.

## Provider catalog

Each `residency_provider_versions` row pins the model, API kind, transport,
gateway identity, regional resource and HTTPS origin, text or image
modalities, credential reference, processing evidence and expiry. Publish a
later version of the same member with `enabled: false` to revoke it. Origins
match exactly: a model name, a hostname that looks European or an endpoint
suffix is not evidence of processing region, and a Global deployment is not
regional.

Source seeds no live provider pool. For Azure OpenAI, use a **regional EU**
deployment and record its SKU and location, its retention and processing terms,
and the same evidence for any gateway in between. Store the API key in the
organization's encrypted secrets under the row's exact `credentialRef`, not as
a Worker binding.

## Enforcement

`authorizeDataResidency` and `authorizeRouteResidency` in
`apps/api/src/services/data-residency.ts` run before budget admission and again
before dispatch authority is returned, for both the kernel and the native tedi
transports. For an `eu` organization:

- A call needs an enabled, unexpired EU member that matches its provider,
  model, transport, gateway and modality. Unknown geography and Auto Router are
  refused. Residency never widens a tedi's model permission or buys capacity.
- The call uses the organization's own key, disables gateway logs and cache,
  rejects redirects and has a short send window. Receipts record policy and
  catalog revisions and references, never the credential value.
- Paths without a regional adapter, such as learning, speech, CMS generation,
  OCR and content embedding, are blocked.
- Failures stop the call before any prompt, attachment, audio or tool result is
  sent: `EU_PROVIDER_POOL_REQUIRED`, `EU_PROVIDER_ROUTE_REQUIRED`,
  `EU_PROVIDER_CREDENTIAL_REQUIRED` or `RESIDENCY_POLICY_UNAVAILABLE`.

A database client reuses a policy read for 60 seconds. When reads keep failing,
an isolate uses the last policy it read for that organization for up to 15
minutes; with none, the call fails closed.

The setting cannot recall bytes already sent or relocate an open provider
session. Drain live voice connections and queued indexing before turning it on.

## Durable Object jurisdiction

`namespace.jurisdiction("eu").idFromName(name)` and `namespace.idFromName(name)`
are different objects, so the model setting must never change an object's id.
The jurisdiction is a property of the installation: the `DO_JURISDICTION`
variable, unset for global ids, read by
`@tedix/worker-kit/durable-objects`. `scripts/lint-do-jurisdiction.ts` rejects
direct addressing calls outside that module.

Moving existing objects to another jurisdiction is a separate migration. It
needs a writer fence, an inventory of logical keys, authenticated export and
import, checksum verification and an explicit cutover. Names, persisted object
pointers, alarms, facets, container sessions and reverse mappings move
together. After new writes, rollback means reverse replay, not changing the
variable back.
