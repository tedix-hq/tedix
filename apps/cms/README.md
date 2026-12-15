# @tedix/cms

Site Builder Worker for the Tedix CMS (Emdash): an MCP server that lets a tedi (or a
human operator) edit, preview, build, and deploy a tenant's site theme.

> **See also:** the public
> [CMS first-use guide](../../docs/public/cms.md) and
> [Cloudflare architecture](../../docs/public/cloudflare-architecture.md) for
> the platform boundary and [AGENTS.md](AGENTS.md) for authoring/behavior rules.

## Overview

`apps/cms` (`tedix-cms`, served at `builder.tedix.dev`) is a Cloudflare Worker
that exposes tenant theme operations as MCP tools over Streamable HTTP at
`/mcp`. It is the control-plane side of Emdash: theme file reads/writes, hot
theme (live preview) revisions, artifact-repo provisioning, template
resync/propagation, preview containers, builds, and deploys/rollbacks all go
through this Worker. It runs entirely on Cloudflare (Workers + Durable
Objects + Containers + Workflows) — no separate Node process.

A per-org `SiteBuilderSandboxRuntime` (Cloudflare Sandbox container, backed by
`@cloudflare/sandbox`) runs the Astro dev server
for live preview and `astro build` for deploys. `apps/cms-runtime`
(`CMS_DISPATCH` service binding) serves the built tenant sites at runtime;
this Worker only handles authoring and deploy orchestration.

## Authentication & Org Routing

Requests to `/mcp` authenticate via Descope JWT (`Authorization: Bearer`) or,
for internal calls from `apps/mcp`, a `PLATFORM_SERVICE_TOKEN` service token
carrying a forwarded human JWT (`X-Forwarded-Authorization`). The target org
is resolved from `X-Tedix-Connection-Label` or `?org=` and authorized against
the caller's Descope tenant memberships (with a 5-minute in-memory cache for
Descope user-load lookups), not per-tenant Descope Console scopes — this
scales to N tenants without manual console configuration per customer.

## MCP Tools

Exposed via `buildSiteBuilderMcpServer` (`src/agent/tools.ts`), grouped by area:

- **Service keys** — provision a CMS service key for an org.
- **Native compositions** — `list_sections`, `get_section`, `create_section`,
  `update_section`, and `delete_section` manage the Emdash section library.
  `set_content_blocks` saves one ordered blocks field with the entry's `_rev`.
  Preserve existing block keys and versions; omit keys for new blocks. Page
  changes remain drafts until `content_publish`; changing a library section
  does not change copies already inserted in pages.
- **Redirects and 404 log** — `list_redirects`, `get_redirect`,
  `create_redirect`, `update_redirect`, and `delete_redirect` manage Emdash
  redirect rules (301/302/307/308, or 410/451 with no destination). The live
  site applies them without a theme deploy. `list_404_log` and
  `get_404_summary` read the paths visitors missed. Reads need Emdash editor
  access; rule changes need Emdash admin access.
- **Theme files** — list/read/write/delete theme files, batch-write multiple
  files. Marketing themes can supply `src/components/public-files/llms.txt`
  for an authored discovery overview. An absent or blank file keeps the native
  published-content index.
- **Theme artifacts** — provision an artifact repo, check/cancel seed status,
  read the current main commit without starting a sandbox or creating credentials,
  load exact source into the disposable sandbox, commit editable files with an
  expected-head check, and read commit status.
- **Template sync** — resync a theme from the template, diff sandbox vs
  template, propagate template files to all orgs.
- **Fleet status** — inspect CMS fleet status across orgs.
- **Preview** — start/check/stop a theme preview container, run and
  check/cancel commands inside the preview container.
- **Build & deploy** — build a theme, check/cancel a build, deploy to live
  CMS, check deploy status, list versions, roll back a deployed version.

A subset of read-mostly tools (`SANDBOX_FREE_CMS_PROXY_TOOLS` in
`src/agent/cms-proxy-runtime.ts`) can be served without spinning up the
sandbox container, via `callSandboxFreeCmsProxyTool` in `src/agent/cms-proxy.ts`.

To generate blog posts or editorial images, configure an organization gateway
in Settings > Providers and list the models it serves. Set the organization's
background model to the text route `gateway/<name>/<model>`. Pass the image
route in the image tool's `model` field or save it in the site's image generation
defaults. The text model must support JSON output. The image model must return
inline images from Chat Completions using the `image` output modality.
Generation runs on the organization's gateway and counts toward its spend limit.

## HTTP Routes

| Route                              | Description                                                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET /health`                      | Liveness check                                                                                                    |
| `POST/GET/DELETE /mcp`             | MCP Streamable HTTP endpoint (theme/build/deploy tools); `GET` without an SSE `Accept` header returns server info |
| `GET /api/image-generation/:jobId` | Poll an `ImageGenerationWorkflow` job's status                                                                    |
| `ALL /preview/:orgSlug/*`          | Proxies to the org's `SiteBuilderSandboxRuntime` container on port 4321 (Astro dev server)                        |

## Cloudflare Workflows

Every starter's locked `src/middleware.ts` runs the theme's own Astro
`onRequest` handler from `src/utils/request-middleware.ts` when the theme has
one, so the theme owns its redirects and rewrites. Without it, the template
keeps its default canonical URL policy. Platform organization
context, authentication and response buffering remain outside that handler.

- **`DeployWorkflow`** (`DEPLOY_WORKFLOW`) — durable, retryable theme deploy:
  preflight → build-and-snapshot → publish-bundle → health-check →
  cleanup.
- **`ImageGenerationWorkflow`** (`IMAGE_GENERATION_WORKFLOW`) — durable image
  generation job.

Deploy admission reserves a generation on the site until its Workflow is terminal.
Repeated requests for the same source reuse the running job; a different source
waits. A retry after a terminal job gets a new generation. Publication uploads
and reads back every declared static asset before activating the server bundle.
Health checks fetch the candidate tenant’s HTML page with its configured public
host, one of its declared CSS/JS assets, and its first image transform, if the
page has one, with caches bypassed. The runtime service binding is used when available. Each response must name
the candidate bundle, including before a public-host cutover. A page without a
declared CSS/JS asset fails health checking.
Failed status details include `phase`, `code`, `retryable`, `rollback`, and a
`correlationId` matching the job ID in server logs; provider error text stays out
of public status.

Both persist status snapshots to `SITE_BUILDER_STORAGE` (R2) alongside the
Workflow's own instance status, so `mapWorkflowStatus`/
`mapImageGenerationStatus` can report phase/message/history even mid-run.

## Bindings (cloudflare.config.ts)

| Binding                     | Type                       | Description                                                     |
| --------------------------- | -------------------------- | --------------------------------------------------------------- |
| `DB`                        | D1                         | Platform site and bundle metadata                               |
| `SITE_BUILDER_STORAGE`      | R2                         | Theme files, service keys, deploy/image-gen status snapshots    |
| `BUNDLES_BUCKET`            | R2                         | Built theme bundles and versions                                |
| `ARTIFACTS`                 | Cloudflare Artifacts       | Artifacts namespace from the installation manifest              |
| `SITE_BUILDER_SANDBOX`      | Durable Object / Container | `SiteBuilderSandboxRuntime` — per-org Astro dev/build container |
| `DEPLOY_WORKFLOW`           | Workflow                   | `DeployWorkflow`                                                |
| `IMAGE_GENERATION_WORKFLOW` | Workflow                   | `ImageGenerationWorkflow`                                       |
| `CMS_DISPATCH`              | Service binding            | The CMS runtime Worker that serves built tenant sites           |
| `API_SERVICE`               | Service binding            | Admits CMS generation through the site owner’s Providers        |

Required secrets (`bindings.secret()`): `DESCOPE_PROJECT_ID`,
`DESCOPE_BASE_URL`, `DESCOPE_MANAGEMENT_KEY`, `CF_ACCOUNT_ID`,
`PLATFORM_SERVICE_TOKEN`, `CMS_INTERNAL_AUTH_TOKEN`.

## Development

```bash
bun run dev              # snapshot template, vp dev (port 3013)
bun run type-check       # verify snapshot, generate binding types, then tsc --noEmit
bun run build            # vp build; also builds the Sandbox container image
bun run snapshot:template  # regenerate the snapshot for every installed scaffold
bun run templates:install  # frozen install of the scaffolds the tests import (tedix, marketing, blank)
bun run test             # vitest run
```

These commands support source development and tests. Starting this Worker alone
does not create a usable CMS preview: authoring needs a provisioned tenant, theme
bundle, storage, and authenticated connection; theme preview/build also needs
the Sandbox container. The root local launcher does not provision that CMS setup.
Use an invited Cloud site for the first editorial trial described in the guide above.

Do not hand-deploy Tedix Cloud from this checkout. This surface
requires Docker to build its container image. Every
Worker secret must be declared in `cloudflare.config.ts`: `cf deploy` deletes
any live secret the config omits.

`src/template-snapshot.ts` is generated (never hand-edited) — it bundles the
CMS starter template so Site Builder can ship it to new tenants without a build-time
filesystem read.

Each theme must keep `src/theme-release.json` with its `upstreamStarterRevision`
(full starter Git commit) and `supportedBlocks` (block slug to integer version
list). For the Tedix-authored starters the revision names the Tedix source
commit; native starters name their Emdash upstream commit. This file belongs to
the theme: when adding or removing a renderer, update its declaration in the same
source commit. Existing themes must explicitly add a declaration matching their
own renderers; a deploy does not fill it from today's starter.

Use `commit_theme_artifact_files` with a structured `themeRelease` object
containing `upstreamStarterRevision` and `supportedBlocks` to add or update the
declaration. Pass `files: []` for a declaration-only migration, or include other
editable files to commit them together. Do not also include
`src/theme-release.json` in `files`. The tool validates the declaration and
writes its JSON under the same `expectedHead` check as the other file changes.

Deploy stages a release manifest and stores it beside the versioned bundle as
`theme-release.json`, including the source revision, locked-template snapshot
SHA-256 and exact `bun.lock` SHA-256. Before upgrading an active site, publication
checks every page of published content in every collection and locale against
the declared block versions. Unversioned Portable Text nodes use their native
renderer and are separate from this versioned-block check. An unsupported block
stops activation with `THEME_BLOCK_UNSUPPORTED`, `blockType` and `blockVersion`;
an unavailable or malformed content read stops it with
`THEME_CONTENT_UNAVAILABLE`. First publication has no live content to check.
`theme_list_versions` includes these release inputs and supported block versions;
older bundles without a release manifest report `release: null`. Snapshot
generation also fails if any required locked file is missing.
