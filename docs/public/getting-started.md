---
sidebar:
  order: 20
title: "Getting started"
topic: "Getting started"
resource_type: tutorial
description: "Run Tedix locally from source and verify that its local data persists."
summary: "First local run from a source checkout"
read_when:
  - Running Tedix locally from a source checkout
  - Evaluating Tedix without a Cloud account
visibility: public
---

# Getting started

This page runs Tedix on your own computer, so you can look around before
asking for anything else. You need no account, and nothing leaves your
machine unless you turn on model calls. In about five minutes you will have
Tedix open in your browser, a first Workspace saved, and, with `--demo`, a
fictional company's Decisions and Activity to click through.

On a Mac? [Download the Tedix app (beta)](./desktop-app.md).

Just want to use the hosted service? [Use Tedix in ChatGPT, Codex and
Claude](./learning-paths/first-plugin.md). To connect the CLI to an invited
Cloud organization instead, [connect to Tedix
Cloud](./learning-paths/first-connection.md): on a Mac the Tedix
app does it without a terminal.

## Run Tedix locally

You need Git, [Bun](https://bun.sh), and Node.js 22.23.4+, 24.22+, or 26.12+ within
those majors on `PATH` (real Node, not a Bun shim; cf, Wrangler, Astro, and Vite+
need it). No account or cloud credentials are needed.

```bash
git clone https://github.com/tedix-hq/tedix.git && cd tedix
bun run-local
```

The launcher installs locked dependencies, starts the API on Cloudflare's local
workerd runtime with a local D1 database, and serves Tedix OS on
`http://localhost:3030`. Open it and name your local organization. Tedix
creates the organization, your owner account, and a first tedi through the
same API contracts Cloud uses. State persists in `.wrangler/run-local`; nothing
contacts a Cloudflare account.

Every server answers on this machine only (loopback), so other devices on your
network cannot reach the local stack.

| Option                                | What it does                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| `--smoke`                             | Onboards into a temporary database, checks the result persists, exits.                        |
| `--demo`                              | Loads a fictional sample company with sending off, kept in `.wrangler/run-local-demo`.        |
| `--inference=local`                   | Enables chat through an OpenAI-compatible model server on this computer.                      |
| `--inference --workers-ai-account=ID` | Turns on model calls through Workers AI on your own Cloudflare account.                       |
| `--ai-routing=auto`                   | Uses the account's default gateway if it can be verified. Otherwise uses Workers AI directly. |
| `--ai-routing=direct`                 | Sends model calls directly to Workers AI.                                                     |
| `--ai-gateway=ID`                     | Sends model calls through the named gateway in the selected account.                          |
| `--verbose`                           | Streams every server log to the terminal instead of `server.log`.                             |
| `--help`                              | Lists every option without starting anything.                                                 |

`--demo` includes a sample Decisions (decisions waiting for you, one card at a
time), Activity (a timeline of what happened) and a saved Today digest.
To run beside another local stack, choose unused ports with
`TEDIX_LOCAL_API_PORT`, `TEDIX_LOCAL_OS_PORT` and `TEDIX_LOCAL_MCP_PORT`.
Their defaults are `8790`, `3030` and `3000`. Worker inspectors, including OS
and MCP, automatically use free ports. Use separate checkouts so each stack
has its own state, service registry and build output. In the second checkout,
for example:

```bash
TEDIX_LOCAL_API_PORT=8890 TEDIX_LOCAL_OS_PORT=3042 TEDIX_LOCAL_MCP_PORT=3043 bun run-local --demo
```

Stop each stack with `Ctrl+C` in its terminal.

The local API generates its own key for app sessions and stored secrets, saved
in `apps/api/.wrangler/local-master-key` for reuse after a restart. Keep that file
with your local data; deleting it invalidates sessions and stored secrets.

The [Tedix CLI](./cli.md) wraps this launcher: `tedix setup` runs it in a
checkout, or clones the source release matching your CLI version when one is
published, and `tedix dev` restarts the saved installation later.
When contributing from a checkout, use `bun run push` to queue, validate, and
publish your changes safely; repeated gate failures pause for a handoff.

### A first offline task

Choose **New workspace**, name it **Supplier review**, and describe the
decision you need to make before your next order. Save it, return to
**Workspaces**, and reopen it. The name and description remain after a refresh
or a restart. Drafting text needs model calls, which the next step turns on.

**Expected result:** the workspace still appears with the same name and
description after you refresh the page. This proves local storage and the local
API path. It does not prove that a tedi ran.

### Turn on model calls

#### Use a model on your computer

Start Ollama, LM Studio, or another OpenAI-compatible server with an installed
chat model. Use the server's API base URL and the model ID it reports. The URL
must be on loopback. For example, with Ollama:

```bash
TEDIX_LOCAL_MODEL_BASE_URL=http://127.0.0.1:11434/v1 \
TEDIX_LOCAL_MODEL_IDS=your-installed-model \
bun run-local --inference=local
```

Use commas to list several model IDs for the same server. The first is the
default. Set `TEDIX_LOCAL_MODEL_API_KEY` in your environment if the server
requires a bearer key. This mode needs no Tedix or Cloudflare account.

In Tedix Desktop, **Open Tedix on this Mac** uses a chat model it finds on a
running local server. If you chose a model in **Chat on this Mac**, Desktop
prefers it when it is available.

#### Use Workers AI

Workers AI model calls are billed to your Cloudflare account. Other data stays
on your machine.

```bash
bunx wrangler login
bunx wrangler whoami        # shows your 32-character account id
bun run-local --inference --workers-ai-account=<account-id>
```

Auto routing checks for your account's existing default gateway at startup
using the Cloudflare CLI (`cf`) and its current credentials. If the gateway
can't be verified, including when `cf` is unavailable, the stack uses Workers
AI directly. Direct calls are billed to the same account and bypass AI Gateway
limits and logging.

Add `--ai-gateway=<gateway-id>` to require a specific gateway in that account,
or use `--ai-routing=direct` to skip the check. Tedix shows the active route
in chat. If a request fails, Tedix keeps that route. To change it, restart the
local stack with different options, then choose **View → Reload** in the Local
Tedix window. Send a small test prompt to confirm replies come back.

With inference on, Home can propose local tool actions for your approval, such
as saving a document. The launcher also starts the MCP gateway on port 3000, so
a coding agent can discover local tools. [Install the CLI](./cli.md) first; local
calls need no login:

```sh
TEDIX_MCP_URL=<local-gateway-url> \
TEDIX_MCP_BEARER_TOKEN=tedix-local-demo \
tedix code 'async () => await discover.search({query: "get_os_output", limit: 2})'
```

Copy the gateway URL from **Gateways** in Tedix OS. The demo token only works
locally.

Local mode covers onboarding, Tedix OS, workspaces and preferences, the API
authentication boundary, migrations, and D1 reads and writes. A workspace app
with server code also runs: the launcher starts the runtime that hosts it, so
the app opens and its calls answer locally. With inference on in the seeded
demo, a tedi you pick in workspace chat answers, and the views it shows load.
Local mode does not run remote tedis, connect outside providers, or deploy
anything.

### Build configuration

`bun run-local` builds Tedix OS with local placeholder values and no Tedix
Cloud identity. Any other `bun run --cwd apps/os build` needs `API_URL`,
`DESCOPE_PROJECT_ID`, and `DESCOPE_BASE_URL` (Descope is the identity
provider), either as `TEDIX_BUILD_*` environment variables or as text
bindings in `apps/os/cloudflare.config.ts`, the Worker's config file. The
build stops and names any missing value. See "Build configuration" in
`apps/os/README.md`.

## Let your coding agent set it up

A coding agent such as Codex or Claude Code can do the local setup for you.
Paste this prompt into it:

```text
Set up Tedix locally from source. Read https://docs.tedix.dev/getting-started
and the README at https://github.com/tedix-hq/tedix, check that Git, Bun and
Node.js 22.23.4+, 24.22+, or 26.12+ within those majors are installed, clone the
repository, and run `bun run-local`.
Do not log in to anything or turn on model calls. When Tedix OS is running,
tell me its URL and stop.
```

## What to try first

- **Local:** create the **Supplier review** workspace from
  [A first offline task](#a-first-offline-task), refresh, and check that it is
  still there.
- **Local:** run the
  [supplier-review example](https://github.com/tedix-hq/tedix/tree/main/examples/supplier-review)
  to import a sample supplier folder as a Workspace document.
- **Local, with model calls:** ask Home to save a short note as a document and
  approve the action it proposes.
- **Cloud:** give a tedi one small task with
  [Give an AI assistant a task](./learning-paths/first-worker.md) and open its run.
- **Cloud:** ask Home what is in progress with
  `tedix ask "Summarize the active work and cite its evidence."`, then run
  `tedix work --help` to see how to list and create Work Items.

## Next

- [Connect to Tedix Cloud](./learning-paths/first-connection.md) to use a live
  organization and its tedis.
- Check [release status](./release-status.md) for the current limits of local
  and Cloud operation.
- Read [core concepts](./concepts.md) for the product vocabulary.
