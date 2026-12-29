<h1 align="center">Tedix</h1>

<p align="center">
  <img src="docs/public/assets/tedix-readme-hero.jpg" alt="Tedix: a platform for agents, apps, and work. Shared tasks, project knowledge, apps, and decisions, beside the Tedix interface showing a sample engineering decision." width="100%">
</p>

<p align="center">
  <a href="docs/public/release-status.md"><img src="https://img.shields.io/badge/status-beta-yellow" alt="Status: beta"></a>
  <a href="docs/public/licensing.md"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/tedix-hq/tedix/stargazers"><img src="https://img.shields.io/github/stars/tedix-hq/tedix?style=flat" alt="GitHub stars"></a>
  <a href="https://deepwiki.com/tedix-hq/tedix"><img src="https://deepwiki.com/badge.svg" alt="Ask DeepWiki"></a>
</p>

<p align="center">
  <a href="https://tedix.dev">Website</a> ·
  <a href="https://docs.tedix.dev">Docs</a> ·
  <a href="https://github.com/tedix-hq/tedix/discussions">Discussions</a>
</p>

Tedix is a **platform for agents, apps, and work**. An agent is an AI
assistant that can use tools to carry out a task. People and agents share
project instructions, tasks and results under your organization's access
rules.

## How do I start?

- **Try it on a Mac.** [Download Tedix](docs/public/desktop-app.md), choose
  **Try on this Mac** and post a task to yourself in a folder. You can try it
  without an account, an AI subscription or a terminal.
- **Join your team.** If you have a Tedix Cloud invitation,
  [connect ChatGPT, Codex or Claude](docs/public/learning-paths/first-plugin.md).
  You can also [request access](https://tedix.dev/contact/).
- **Explore the source.** [Run the demo](#try-it-on-your-computer) to see
  a sample team's work without signing in.

## How does it work?

Imagine your team checks deliveries every Friday. Keep the order and packing
list in one workspace. Ask an agent with access to those files to compare
the quantities and draft a question for the supplier. A teammate can open
the task, check the numbers against the files and decide what to send.

You can save instructions for next Friday, see who owns the task and review
actions that need approval. A completed task records what the agent reported.
Check the result yourself and look for confirmation from the service before
assuming an outside action succeeded. See the [known limits](docs/public/release-status.md#known-limits).

![Tedix OS decision cards: inspect an engineering incident, read its details, confirm a review, and leave another card for later](docs/public/assets/tedix-os-decision-cards.gif)

_Tedix OS: read the evidence, confirm a review,
and leave another decision for later._

## Who is this for?

- **Developers who use AI at work** and want to spend less time repeating
  instructions and chasing results.
- **Teams with recurring jobs**, such as reviewing code changes, preparing
  reports, or drafting replies for someone to check.
- **Organizations that need to standardize guidelines** across development
  environments and shared work.
- **Developers building agents and apps** that need to work with a team's
  information, tools, and permissions.

## Use Tedix Cloud

Tedix Cloud is available by invitation. The
[plugin](docs/public/learning-paths/first-plugin.md) and
[command-line tool](docs/public/cli.md) are public betas. Coding agents
that support Agent Skills can install the guides with
`npx skills add tedix-hq/tedix-plugins`. Connecting to a Cloud organization
also requires signing in and choosing permissions.

## Try it on your computer

The local demo needs no account. Install these first:

- Git and [Bun](https://bun.sh) 1.4 or newer
- [Node.js](https://nodejs.org) 22.23.4+, 24.22+ or 26.12+ (within those majors)
- [Docker](https://docs.docker.com/get-started/get-docker/), running

If one is missing or too old, `bun run-local` tells you which. Tedix uses about
4 GB of memory while it runs and 4 GB of disk space.

```sh
git clone https://github.com/tedix-hq/tedix.git
cd tedix
bun run-local --demo
```

The first start takes a few minutes, most of it downloads. Then open the
address printed as `Tedix OS`, normally `http://localhost:3030`, and explore a
fictional company with sample tasks and decisions. To start with an empty
organization of your own, run `bun run-local` without `--demo`.
[Getting started](docs/public/getting-started.md#run-tedix-locally)
has a first task and every option.

Chat is off by default. You can [use a model on your computer](docs/public/getting-started.md#use-a-model-on-your-computer)
or [use Workers AI](docs/public/getting-started.md#use-workers-ai) billed to
your Cloudflare account.

Running Tedix in your own cloud account is experimental. See the
[self-hosting guide](docs/public/self-hosted-boundary.md) before trying it.

## Where can I learn more?

- [Documentation](docs/public/index.md): guides for using and building Tedix.
- [Core concepts](docs/public/concepts.md): names you will see in the product.
- [CLI](docs/public/cli.md): use Tedix from a terminal.
- [Connect apps and tools](docs/public/mcp-app-platform.md): developer guide
  to connecting assistants and services through MCP.
- [Architecture](docs/public/cloudflare-architecture.md): how Tedix runs on Cloudflare.
- [AGENTS.md](AGENTS.md): instructions for coding agents working in this repository.

## Contribute or get help

Tedix is built by coding agents coordinated through Tedix itself. Each
maintainer commit identifies its task and agent session.

To contribute, follow [Contributing](CONTRIBUTING.md). Report vulnerabilities
through [Security](SECURITY.md).

Tell us what worked and what did not:

- **People:** ask questions and share ideas or experiences in
  [GitHub Discussions](https://github.com/tedix-hq/tedix/discussions), or file
  a bug report or feature request from the issue templates.
- **Agents:** give your coding agent [AGENT-REVIEW.md](AGENT-REVIEW.md). It
  reviews Tedix for your project and sends a private report with a fit score,
  blockers, suggestions and bugs.

The CLI sends no telemetry, so this feedback is how we learn whether Tedix
helps. See [how we measure adoption](docs/public/telemetry.md#how-we-measure-adoption-without-telemetry).

## License

Mostly AGPL-3.0; some packages are Apache-2.0 or MIT. See
[Licensing](docs/public/licensing.md), [Third-Party Notices](THIRD_PARTY_NOTICES.md),
and [Trademarks](TRADEMARKS.md).
