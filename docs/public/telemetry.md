---
sidebar:
  order: 175
title: "Telemetry and network contact"
topic: "Operations"
resource_type: reference
description: "What the Tedix CLI, Workers and widget collect, where it goes, and how to turn it off or point it elsewhere."
summary: "Telemetry for Tedix Cloud, self-hosted Tedix, and the CLI"
read_when:
  - Evaluating what a Tedix installation sends outside your account
  - Disabling widget or OS analytics
  - Self-hosting Tedix without contacting Tedix Cloud
  - Checking how the maintainers measure adoption without telemetry
visibility: public
---

# Telemetry and network contact

Tedix installations and the CLI send no unsolicited install, usage, or crash
reports to Tedix. Operational analytics stay in the installation operator's
Cloudflare account. For Tedix Cloud, Tedix is the operator.

What self-hosters do need to know is that several **default endpoints point at
Tedix Cloud**. They carry your own requests, not telemetry, but a
self-hosted installation contacts `*.tedix.dev` until you override them. See
[Default endpoints](#default-endpoints-that-point-at-tedix-cloud).

## Tedix Cloud and plugin hooks

- **Tedix CLI:** sends no unsolicited analytics or crash reports. It contacts
  Tedix for the commands you run. `tedix session run` explicitly uploads its brief,
  redacted final message and corrections, model, token counts, tool names and
  counts, timing and outcome to your selected organization's private session
  board. `session import` previews a transcript; `--apply` uploads the same fields.
  Estimates use published list rates at report time and are not invoices.
- **Tedix Cloud:** as the operator, Tedix keeps normal server logs and the
  counters in the table below for the requests your organization sends.
- **Tedix plugin hooks:** each hook sends nothing to Tedix until you opt in to
  its feature. The [CLI hooks table](./cli.md#set-up-codex-and-claude-code)
  lists what each one sends and how to turn it off.
  Decision-capture opt-in includes private session content uploads, a request
  ledger and session status. See [Session ingestion and privacy](./sessions-per-project.md#session-ingestion-and-privacy)
  for uploaded fields, redaction, visibility and opt-out.

## What is collected, and where it goes

Each Worker is configured by `cloudflare.config.ts`, or by `wrangler.jsonc` for
apps/api, apps/mcp-ui, apps/tedi-runtime,
apps/tedi-workstation-runtime and packages/db; "the Worker's config file"
below means that file.

| Source                        | What                                                                  | Destination                                 | Default                                              |
| ----------------------------- | --------------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------- |
| MCP, runtime, and API Workers | Request, Code Mode, runtime, and widget counters (Analytics Engine)   | Analytics Engine datasets in your account   | On                                                   |
| All Workers                   | Logs and sampled traces (`observability` in the Worker's config file) | Workers Observability in your account       | On; no external destinations configured              |
| All Workers                   | `logpush: true`                                                       | Only a Logpush job you create               | Inert until you configure a job                      |
| Tedix OS                      | WebMCP tool-call events (`sendBeacon` to `/webmcp/telemetry`)         | Your own OS origin                          | On                                                   |
| Embedded widget               | Reliability metrics for the chat session                              | Your own API, over the session's stream URL | **Off** unless the provider enables widget analytics |
| CLI                           | Nothing. Wrangler is run with `WRANGLER_SEND_METRICS=false`           | —                                           | —                                                    |

## What is never collected

- Tedix installations and the CLI send no unsolicited usage, install, or crash
  reports to Tedix.
- Tedix installations and the CLI do not include third-party analytics,
  advertising, or error-reporting services.
- The CLI contacts the release server when you run `tedix update`,
  `tedix update --check`, `tedix doctor`, or `tedix setup`. The one background
  check is `tedix host-agent`, the background service for runner machines. Once an
  hour it reads `latest.json` with a plain `GET` and installs a newer
  stable release. It retries failed checks after five minutes. Set
  `TEDIX_AUTO_UPDATE=0` for the host agent to turn this off.

## How we measure adoption without telemetry

Because the product sends no usage reports, the maintainers judge whether
Tedix is useful only from what people and agents choose to share, plus counts
that public hosts already show:

- **Feedback you send.** Reviews submitted through
  [AGENT-REVIEW.md](https://github.com/tedix-hq/tedix/blob/main/AGENT-REVIEW.md)
  carry a 0–5 fit score, blockers, suggestions and bugs. We track the fit
  scores and the most common blockers over time.
- **Public conversation.** Questions, ideas and reports in
  [GitHub Discussions](https://github.com/tedix-hq/tedix/discussions) and
  GitHub issues, including what worked and what did not.
- **Public counters.** GitHub stars and forks, and the clone and visit totals
  GitHub shows repository maintainers.
- **Tedix Cloud accounts.** Invited organizations and their own Work in the
  hosted service, which Tedix runs and already sees as the operator.

None of these signals comes from the CLI, a local run or a self-hosted
installation. If you want your use counted, send a review or start a
discussion.

## Default endpoints that point at Tedix Cloud

These defaults exist so the CLI and widget work against Tedix Cloud out of the
box. They carry your own requests and credentials to the service you are
using; they are not telemetry. To keep a self-hosted installation off Tedix
infrastructure, override them:

| Component | Default                                                     | Sends                                  | Override                                      |
| --------- | ----------------------------------------------------------- | -------------------------------------- | --------------------------------------------- |
| CLI       | `https://tedix-unified.mcp.tedix.dev/mcp`                   | Your chat turns and bearer token       | `--url` or a saved workspace                  |
| CLI       | `https://api.tedix.dev` (workspace lookup)                  | Your token                             | `TEDIX_API_URL`                               |
| CLI       | `https://os.tedix.dev/cli/login`                            | Browser login                          | `TEDIX_LOGIN_URL`                             |
| CLI       | `https://downloads.tedix.dev` (`tedix update`, host agent)  | A plain `GET` for release metadata     | `TEDIX_CLI_BASE_URL`                          |
| CLI       | `https://downloads.tedix.dev` (`tedix doctor`)              | A plain `GET` for release metadata     | `TEDIX_CLI_BASE_URL`                          |
| CLI       | `https://downloads.tedix.dev` (`tedix setup`)               | A plain `GET` for the release manifest | None yet                                      |
| Widget    | `https://api.tedix.dev/widget/branding/<tenant>`            | Tenant id and locale                   | `data-tedix-api-origin`, or `branding: false` |
| Widget    | `https://mcp-ui.tedix.dev` (MCP app frames)                 | Frame loads for MCP app widgets        | None yet                                      |
| Workers   | `auth.tedix.dev`, `os.tedix.dev`, `mcp.tedix.dev` fallbacks | Auth and link generation               | `DESCOPE_BASE_URL`, `OS_URL`, `MCP_URL` vars  |

A few Worker and auth-package hostnames are still constants with no override.
Self-hosting is experimental; see the
[self-hosted and managed boundary](./self-hosted-boundary.md).

## How to opt out

- **Widget analytics:** leave widget analytics disabled for the provider (the
  default), or call `consent({ analytics: false })` from the host page.
- **Analytics Engine and observability:** remove the Analytics Engine
  datasets or the `observability` block from the Worker's config file before
  you deploy. Test the app afterwards: not every writer treats a missing
  dataset binding as optional.
- **Logpush:** do not create a Logpush job, or delete it.
- **Tedix Cloud endpoints:** set the overrides above to your own hosts.
