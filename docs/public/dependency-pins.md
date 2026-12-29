---
sidebar:
  order: 145
title: "Dependency pins, overrides and patches"
topic: "Operations"
resource_type: reference
description: "Why Tedix pins dependencies exactly, overrides transitive versions, and carries local patches."
summary: "Dependency pinning policy and the root package.json sources for overrides and patches"
read_when:
  - Upgrading a dependency that is pinned exactly, overridden or patched
  - Wondering why a prerelease or canary version is in the lockfile
visibility: public
---

# Dependency pins, overrides and patches

The root `package.json` `catalog` is the single version source; workspaces
write `"catalog:"`. Most entries are caret ranges because `bun.lock` already
makes installs reproducible. An entry is exact only when a patch release would
change behaviour. Upgrade any of them as one reviewed change, together with
the items named beside it.

The current inventory lives in `package.json`: `catalog`, `overrides`, and
`patchedDependencies`. The tables below explain the main compatibility rules;
read those fields for the complete package list and current versions.

## Exact pins

| Package                            | Pinned to                                                   | Why                                                                                                                                                                                                                                                                                          | Upstream                                                                                                                       |
| ---------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `@orpc/*`                          | a 2.0 beta                                                  | Prerelease: a beta bump can break the API with no semver signal. All `@orpc/*` packages move together.                                                                                                                                                                                       | [middleapi/orpc](https://github.com/middleapi/orpc)                                                                            |
| `drizzle-orm`                      | a 1.0 release candidate                                     | Prerelease, as above. The D1 rules in `packages/db/AGENTS.md` are written against this version.                                                                                                                                                                                              | [drizzle-team/drizzle-orm](https://github.com/drizzle-team/drizzle-orm)                                                        |
| `@cloudflare/sandbox`              | `1.0.3`                                                     | Runtime-coupled: Workstation, CMS and Docs extend app-owned Durable Objects, use native `ctx.container` RPC, and copy the matching v1 `sandbox-shim` into each image. Upgrade the SDK and donor image together.                                                                              | [cloudflare/sandbox-sdk](https://github.com/cloudflare/sandbox-sdk)                                                            |
| `vite-plus`, `vitest`, `vite`      | exact; `vite` is an alias of `@voidzero-dev/vite-plus-core` | `vp fmt` bundles a specific formatter, so this version decides the bytes the format check compares. `vite` is aliased to the Vite+ core, as Vite+ documents, and `vitest` must equal the version `vite-plus` depends on (`vp toolchain vitest`). Keep the core version equal to `vite-plus`. | [voidzero-dev/vite-plus](https://github.com/voidzero-dev/vite-plus)                                                            |
| `wrangler`, `agents`               | exact                                                       | Deploy and runtime behaviour at the edge.                                                                                                                                                                                                                                                    | [cloudflare/workers-sdk](https://github.com/cloudflare/workers-sdk), [cloudflare/agents](https://github.com/cloudflare/agents) |
| `emdash`, `@emdash-cms/cloudflare` | exact, matching release line                                | Keep each installation's package pair, local patches, and lockfile aligned. Regenerate the embedded snapshot when starter dependencies change.                                                                                                                                               | [emdash-cms/emdash](https://github.com/emdash-cms/emdash)                                                                      |

Upgrade `agents`, `@cloudflare/ai-chat` and the Pi packages together. AI Chat
0.13.0 requires Agents 0.37.0 or later. Agents 0.38.1 names Pi 1.11 as its peer
but runs unchanged on the Pi 1.12 used here. Do not
roll a deployed Pi upgrade back: an earlier Pi cannot always read what a later
one stored, so fix a bad deploy with a new commit.

The current `@earendil-works/pi-ai` release pins its provider clients exactly:
`@anthropic-ai/sdk` 0.129.0, `@google/genai` 3.6.1, `openai` 7.59.0, and
`@aws-sdk/client-bedrock-runtime` 3.1127.0. Keep those upstream dependencies
with Pi rather than overriding them across untested provider API changes.
Upgrade them through a compatible Pi release. Tedix's AI SDK providers are
updated independently.

## Overrides

Security overrides pin `dompurify` to 3.5.2, `body-parser` to 2.4.0 and
`fast-uri` to 4.2.4. Undici uses version-scoped overrides: 7.x consumers stay
on 7.30.5 and 8.x consumers stay on 8.14.1. This includes Miniflare's exact
7.x dependency without moving it to a different major. Bun 1.4.5 writes these
scoped rules in lockfile format 3; keep the manifest and lockfile together.
The independently installed CMS starters carry the same security overrides
in their manifests and lockfiles, and in the generated template snapshot.
Review these pins against upstream security releases when upgrading callers.

| Override             | Why                                                                                                                                                                                                                                           | Upstream                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `zod`                | Forces one zod copy. The AI SDK and `@orpc/zod` check schemas by identity, and several transitive packages still request zod 3; without the override the lockfile resolves several zod versions and schemas fail at runtime.                  | [colinhacks/zod](https://github.com/colinhacks/zod)                                   |
| `chat`               | Uses the catalog version for transitive requests as well as direct dependencies. The lockfile resolves `chat` and its Telegram/shared adapters to 4.49.0, satisfying the `agents` peer range. Review upgrades with `agents` and the adapters. | [vercel/chat](https://github.com/vercel/chat)                                         |
| `@opentelemetry/api` | Forces one copy. Packages that take it as an optional peer otherwise install twice, and their types stop matching.                                                                                                                            | [open-telemetry/opentelemetry-js](https://github.com/open-telemetry/opentelemetry-js) |
| `vite`, `vitest`     | Apply the catalog versions above to transitive requests too, including `vite-plus`'s own.                                                                                                                                                     | —                                                                                     |

## Patches

The root `patchedDependencies` names the following packages.
`bun.lock` records the same patch paths.

- `patches/emdash@1.8.0.patch` handles the Worker Loader transaction path,
  guarded collection deletion, registry bundle validation and required plugin
  lifecycle hooks, external-auth roles, import/seed fencing, locale-aware
  taxonomy archives, and atomic menu replacement.
- `patches/@emdash-cms/cloudflare@1.8.0.patch` implements the collection-deletion
  registry guard using D1 batches or Durable Object `transactionSync`.
- `patches/agents@0.38.1.patch` preserves the admission check before a native
  facet wake is armed or dispatched. It also exposes `Symbol.dispose` on
  renewing Workflow stubs so the SDK releases the current stub at the end of
  the run.
- `patches/@modelcontextprotocol/server-memory@2.2.4.patch` records the
  packaged upstream license as an SPDX expression in the npm manifest.

The shared runtime and all six CMS starters use EmDash 1.8.0. Each starter
carries its patches under `apps/cms/templates/*/patches/`.
The forms patches exclude raw visitor IPs from stored submissions and default
new forms to 30-day retention. Each patched dependency has an entry in `THIRD_PARTY_NOTICES.md`,
and `bun run oss:check` fails on a patch without one.
Review the actual hunks on every upgrade and remove fixes supplied upstream.
