---
sidebar:
  order: 20
title: "Getting started"
topic: "Getting started"
resource_type: tutorial
description: "Try Tedix without an account, save your first task on a Mac or run the local demo from source."
summary: "Choose a first task on a Mac or run Tedix from source"
read_when:
  - Running Tedix locally from a source checkout
  - Evaluating Tedix without a Cloud account
visibility: public
---

# Getting started

**On a Mac**, [download Tedix](./desktop-app.md) and choose **Try on this Mac**.
You can [post a task to yourself](./desktop-app.md#work-on-a-folder-on-this-mac)
and check that it stays in your folder's workspace. You need no Tedix
account, terminal, Docker or AI model.

**Joining a team?** Tedix Cloud is available by invitation. Follow the
[chat setup guide](./learning-paths/first-plugin.md) or
[connect the CLI](./learning-paths/first-connection.md).

**Running from source?** Follow the steps below to save a workspace in
your browser. The default setup needs no account and makes no model calls.

## Run Tedix locally

You need Git, [Bun](https://bun.sh), and Node.js 22.23.4+, 24.22+, or 26.12+ within
those majors on `PATH` (real Node, not a Bun shim; cf, Wrangler, Astro, and Vite+
need it). You also need Docker running (Docker Desktop, OrbStack or Colima):
Tedix keeps its main data in PostgreSQL, as it does in the cloud, and the
launcher starts a local PostgreSQL 17 server for you. No account or cloud
credentials are needed.

```bash
git clone https://github.com/tedix-hq/tedix.git && cd tedix
bun run-local
```

Open the address printed as `Tedix OS`, normally `http://localhost:3030`.
Name your local organization. Tedix creates your owner account and a
first agent, called a tedi. [Save a workspace](#a-first-offline-task)
to check that your changes persist.

Open **Apps → Browse apps** to see a bundled selection from the public App
Store. Browsing and installing supported entries does not contact Tedix Cloud.
Tools that connect to an app provider need internet access to that provider.

The launcher installs dependencies, starts the API and saves data in
`.wrangler/run-local`. To explore a fictional company instead, run
`bun run-local --demo`. **Use sample data only in the demo.** When its
default data folder is more than a week old, the next demo launch
deletes and rebuilds it, keeping any old SQLite database files. The regular
local workspace is separate.

Each data folder gets its own PostgreSQL container and Docker volume,
published on a loopback port. Ctrl+C stops the servers and shuts PostgreSQL
down cleanly; the next `bun run-local` starts it again with the same data.
`--smoke` uses a temporary server and removes it when it exits. To use a
PostgreSQL server you already run on this computer, set
`TEDIX_LOCAL_CORE_DATABASE_URL` to its loopback address, for example
`postgres://postgres@127.0.0.1:5432/tedix`. To delete a data folder's
PostgreSQL data, remove its container and volume: both are named
`tedix-local-core-…` (`docker ps -a --filter label=dev.tedix.local-postgres`).

To run without Docker, set `TEDIX_LOCAL_POSTGRES_DIR` to the folder of a
PostgreSQL 17 installation, the one that holds `bin/postgres`. The launcher
then starts its own server from it, with the data in the `postgres` folder of
the data folder. The Mac app works this way, with a PostgreSQL it brings along.

**Data from before Tedix used PostgreSQL is not moved over.** Older versions
kept local data in SQLite files inside the data folder. A data folder that has
only those files now starts with an empty workspace. The old files stay on disk,
unchanged.

Every server answers on this machine only (loopback), so other devices on your
network cannot reach the local stack.

| Option                                | What it does                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| `--smoke`                             | Onboards into a temporary database, checks the result persists, exits.                        |
| `--restart-smoke`                     | Boots twice on the same temporary data and checks a change survives the restart.              |
| `--demo`                              | Loads a fictional sample company with sending off, kept in `.wrangler/run-local-demo`.        |
| `--inference=local`                   | Enables chat through an OpenAI-compatible model server on this computer.                      |
| `--inference --workers-ai-account=ID` | Turns on model calls through Workers AI on your own Cloudflare account.                       |
| `--ai-routing=auto`                   | Uses the account's default gateway if it can be verified. Otherwise uses Workers AI directly. |
| `--ai-routing=direct`                 | Sends model calls directly to Workers AI.                                                     |
| `--ai-gateway=ID`                     | Sends model calls through the named gateway in the selected account.                          |
| `--verbose`                           | Streams every server log to the terminal instead of `server.log`.                             |
| `--help`                              | Lists every option without starting anything.                                                 |

In the demo, open **Decisions** to review a sample request or **Activity**
to see what happened. You can also read a saved **Today** digest.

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
as `local-master-key` in the data folder for reuse after a restart. Deleting it
invalidates sessions and stored secrets.

The [Tedix CLI](./cli.md) wraps this launcher: `tedix setup` runs it in a
checkout, or clones the source release matching your CLI version when one is
published, and `tedix dev` restarts the saved installation later.

### A first offline task

In the regular local setup, choose **New workspace**. Name it **Supplier
review**, describe what you need to check before ordering again and choose
**Create workspace**. Refresh the page and reopen it from **Workspaces**.
Check that the name and description are still there. You have saved a
workspace without calling an AI model.

### Turn on model calls

Stop the launcher with `Ctrl+C` before restarting with either option.
If you started with `--demo`, keep that flag to use the same sample company.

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

Models on your computer get a short prompt. Home first picks what to do, then
writes the reply in a second request. This lets small models such as Qwen2.5
0.5B and 1.5B answer simple questions and repeat exact text you ask for.
Requests that need tools work better with a larger model.

In Tedix Desktop, **Try on this Mac** uses a chat model it finds on a
running local server. In **Options**, choose a local model and select
**Open Chat** to use it in Tedix OS. Ollama can take most of a Mac's memory
if you set no limit; see
[Keep Ollama from filling your Mac's memory](./desktop-app.md#keep-ollama-from-filling-your-macs-memory).

#### Use Workers AI

Tedix sends prompts and any content used for the reply to Cloudflare.
Your Cloudflare account pays for these calls.

```bash
bunx wrangler login
bunx wrangler whoami        # shows your 32-character account id
bun run-local --inference --workers-ai-account=YOUR_ACCOUNT_ID
```

Replace `YOUR_ACCOUNT_ID` with the account ID from `whoami`.
Auto routing checks for your account's existing default gateway at startup
using the Cloudflare CLI (`cf`) and its current credentials. If the gateway
can't be verified, including when `cf` is unavailable, the stack uses Workers
AI directly. Direct calls are billed to the same account and bypass AI Gateway
limits and logging.

Add `--ai-gateway=<gateway-id>` to require a specific gateway in that account,
or use `--ai-routing=direct` to skip the check. Tedix shows the active route
in chat. If a request fails, Tedix keeps that route. To change it, restart the
local stack with different options and refresh the browser. In the Local
Tedix window, choose **View → Reload**. Send a short message to check
that chat works.

### Use local tools

With model calls on, Home can propose local tool actions for your approval, such
as saving a document. The launcher also starts the MCP gateway on port 3000, so
a coding agent can discover local tools. [Install the CLI](./cli.md) first; local
calls need no login:

```sh
TEDIX_MCP_URL="YOUR_LOCAL_GATEWAY_URL" \
TEDIX_MCP_BEARER_TOKEN=tedix-local-demo \
tedix code 'async () => await discover.search({query: "get_os_output", limit: 2})'
```

Replace `YOUR_LOCAL_GATEWAY_URL` with the address from **Gateways** in
Tedix OS. The demo token only works locally.

You can also open a workspace app that runs code on the local server.
In the demo with chat enabled, choose a tedi in workspace chat and ask it
a question. Local mode does not run remote tedis or deploy anything.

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

- Import a sample folder as a workspace document with the
  [supplier review example](https://github.com/tedix-hq/tedix/tree/main/examples/supplier-review).
- With chat enabled, ask Home to save a short note. Check the proposed
  action before approving it, then open the saved document.

## Next

- [Give an agent a task and find its result](./learning-paths/first-worker.md).
- Check [release status](./release-status.md) for local and Cloud limits.
- Look up unfamiliar names in [core concepts](./concepts.md).
