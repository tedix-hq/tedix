---
sidebar:
  order: 110
title: "Release status"
topic: "Reference"
resource_type: reference
description: "What is available today: public source, invited Cloud beta, public CLI beta, and experimental self-hosting."
summary: "The single place that states Tedix availability and release policy"
read_when:
  - Checking what Tedix offers today
  - Deciding between Tedix Cloud, local mode, and self-hosting
  - Checking how source, releases, and commits are published
visibility: public
---

# Release status

You can try Tedix on a Mac or run the source without a Tedix account.
Tedix Cloud is available by invitation. Beta features can change.
Check the [known limits](#known-limits) before relying on a result.

## Available today

| Product                | Status       | How to start                                                                                                                                                                                                                       |
| ---------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop app            | Beta         | [Download the Mac app](./desktop-app.md). Choose **Try on this Mac** to try a folder or **Sign in to Tedix Cloud** to use Cloud.                                                                                                   |
| Tedix Cloud            | Invited beta | Join a team or, once approved, create an organization. [Check credit limits](./credits-and-billing.md).                                                                                                                            |
| Providers              | Available    | Owners open **Settings → Providers** to choose Tedix credits, add your own key or gateway, or set a spend limit. [Read the guide](./providers.md). A **Plan on a runner** (Codex or Claude) needs your own plan for that provider. |
| Computers              | Available    | Open **Computers** to see each Mac's agents, what they are doing, and shared limits. Adding a Mac uses the [Desktop app (beta)](./desktop-app.md). [Read the guide](./computers.md).                                               |
| Needs you              | Available    | Open **Work → Needs you** to answer questions, review approvals and proposed work. [Read the guide](./needs-you.md).                                                                                                               |
| Tedix plugin           | Public beta  | [Connect Claude Code, Codex or ChatGPT desktop](./learning-paths/first-plugin.md). Claude chat and Cowork use a connector.                                                                                                         |
| Tedix CLI              | Public beta  | [Install the command-line tool](./cli.md). You need an invitation to use it with Cloud.                                                                                                                                            |
| Source                 | Public       | Clone [tedix-hq/tedix](https://github.com/tedix-hq/tedix) to read or run the code on `main`.                                                                                                                                       |
| Local mode from source | Preview      | [Run `bun run-local`](./getting-started.md) to create a workspace or add `--demo` for sample data.                                                                                                                                 |
| Self-hosting           | Experimental | [Check the limits](./self-hosted-boundary.md). There is no upgrade or backup guarantee.                                                                                                                                            |

Cloud plans have monthly credit limits. Pay-as-you-go is off by default.
An organization owner can enable it and set a monthly cap.

The [plugin repository](https://github.com/tedix-hq/tedix-plugins) publishes
the plugin and its skills. A ChatGPT workspace that allows custom MCP
servers has a [separate connection option](./desktop-app.md#use-tedix-cloud).
For Devin or OpenCode, use **Settings → Agents** in the Mac app.

To request Cloud access, use the [contact page](https://tedix.dev/contact/).
Ask questions and share ideas in
[GitHub Discussions](https://github.com/tedix-hq/tedix/discussions). Report a
security issue privately to [security@tedix.dev](mailto:security@tedix.dev).

## Releases

[Download Tedix](./download.md) or browse [published releases](./download.md#releases).

The CLI ships versioned `cli-v*` releases. When `main` passes the deploy gate,
the publisher checks for CLI source or changeset differences since the last CLI
tag. If there are changes, it tags and publishes that commit. On a supervised
standalone install, the host agent checks for a new version once an hour, so it
can take up to an hour to pick up a release; `tedix update` installs a release
right away. The CLI has no nightly, candidate, or long-term-support channel.
Tedix for Mac also ships a separate Tedix Nightly build, which updates from its
own nightly releases; the regular app follows stable releases only.

When `main` passes the deploy gate with changes under `apps/desktop/`, the
[Desktop release request workflow](https://github.com/tedix-hq/tedix/actions/workflows/desktop-release-request.yml)
saves a `desktop-release-request-<commit SHA>` artifact on its run. The JSON
request gives private operations the commit range, comparison link, and
successful gate run. Private operations signs and publishes the app separately.

Tedix Cloud builds from product `main` plus private operational configuration:
credentials, live account settings, and runbooks. Public source does not
change this deployment boundary. Product code and patches belong in the
product repository; operations remain private.

A Tedix Cloud release redeploys only the services whose source changed since
the last release. For example, a change to these public guides updates the
docs site and leaves the API and agents running as they were.

## Commits

Maintainers commit directly to `main`. Commit messages and author identities
are as public as the files: they name a real person or agent, never a customer,
and never carry a credential or infrastructure identifier. The pre-push secret
scan checks messages and authors as well as files.

Maintainer commits keep their `Work-Item:` and `Agent-Session:` trailers. They
identify the maintainer task and the agent session that made the change; the
ids do not resolve publicly. Pull requests are currently disabled; see
[CONTRIBUTING.md](https://github.com/tedix-hq/tedix/blob/main/CONTRIBUTING.md).

## Known limits

- Remembering a conversation is not learning for good. Facts and skills are
  stored separately, and each run picks the ones it needs.
- A completed run records what the tedi reported. It does not check that the
  reply is correct.
- An outside action (a sent message, a created record) is confirmed only by the
  provider's own reference, not by the run finishing.
- Each tedi runs two delegated tasks at a time by default; more wait in a
  queue. Other delegation limits apply only where an organization policy turns
  them on.
- An agent session's report of success is not verification. Coding Work
  finished by a local runner usually needs a commit on `main`. Work accepted
  with a different deliverable needs the matching proof from its admitted
  Attempt; see [Local runner](./agent-guide.md#local-runner). Work can be
  completed by its owner, steward or an organization admin, or by the runner
  when policy permits and it has verified the evidence.
- The source launcher makes no model calls by default. You can
  [use a local model](./getting-started.md#use-a-model-on-your-computer)
  or [pay for Workers AI](./getting-started.md#use-workers-ai) through your
  own Cloudflare account. Neither option deploys Tedix.
- [Mac folder tasks](./desktop-app.md#try-an-agent) can send data to a
  provider depending on the agent or model you select.
- The own-account deployment path has not been re-validated against the
  current `main`.
