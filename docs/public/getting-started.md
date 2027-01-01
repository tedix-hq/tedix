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

Install these first:

- Git and [Bun](https://bun.sh) 1.4 or newer. On Linux, Bun's installer needs `unzip`.
- [Node.js](https://nodejs.org) 22.23.4+, 24.22+ or 26.12+ (within those majors)
- [Docker](https://docs.docker.com/get-started/get-docker/), running. Tedix starts
  its own PostgreSQL 17 database in it. You can also
  [run without Docker](#run-without-docker).

If one is missing or too old, `bun run-local` tells you which. Tedix uses about
4 GB of memory while it runs and 4 GB of disk space.

```bash
git clone https://github.com/tedix-hq/tedix.git && cd tedix
bun run-local
```

The first start takes a few minutes: it installs dependencies, sets up the
database and builds the screens. Then open the address printed as `Tedix OS`,
normally `http://localhost:3030`, and name your organization. A short welcome
asks for your name; you can skip its steps. Stop Tedix with `Ctrl+C`. Your data
is there again at the next start.

To explore a fictional company instead, run `bun run-local --demo`. Open
**Work → Needs you** to review sample requests and **Work → Updates** to see
what happened. **Use sample data only in the demo**: when it is more than a
week old, the next demo start deletes and rebuilds it. Your own local
organization is separate.

To try a team question, leave `bun run-local --demo` running and run
`bun scripts/local-team-question.ts` in a second terminal in the checkout.
Local Owner asks Alex and Maya about a sample invoice. Each fictional teammate
reads a separate inbox and saves a different answer. Open the printed link as
Local Owner to read both replies. No login is needed and sending stays off.

To try a handover, open **Team → Members**, open Alex's actions menu and choose
**Remove member**. Choose a new owner for the Stockroom workspace, its files,
tasks and links. The sample connection transfers too and has no account attached.
This changes the saved demo, so try the team question before removing Alex.

### A first offline task

Choose **Workspaces → New workspace**. Name it **Supplier review**, describe
what you need to check before ordering again and choose **Create workspace**.
Everyone in your organization can open this workspace and build in it.
Refresh the page and reopen it from **Workspaces**. You have saved a
workspace without calling an AI model.

A skill with a script runs here too. Open it from **Skills** and choose
**Run now**. This needs no AI model unless one of the skill's steps asks one.

Next, import a sample folder into it with the
[supplier review example](https://github.com/tedix-hq/tedix/tree/main/examples/supplier-review),
or open **Apps → Browse apps** to add an app from the public App Store.
Tools that connect to an app provider need internet access to that provider.

### Options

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

The [Tedix CLI](./cli.md) can do this for you: `tedix setup` runs the
launcher in a checkout, or clones the source release that matches your CLI
version when one is published. `tedix dev` starts the saved installation later.

### Where your data is

Everything stays on this computer, and no other device on your network can
reach it. Data is saved in `.wrangler/run-local`, or `.wrangler/run-local-demo`
for the demo. Each of these folders has its own PostgreSQL container and Docker
volume, both named `tedix-local-core-…`. To delete that data, remove both
(`docker ps -a --filter label=dev.tedix.local-postgres` lists the containers).

Keep the file `local-master-key` in the data folder. Without it, saved app
sessions and secrets stop working. Data from versions before PostgreSQL is not
moved over; the old SQLite files stay in the folder, unchanged.

### Run without Docker

- **A PostgreSQL server on this computer:** set `TEDIX_LOCAL_CORE_DATABASE_URL`
  to its address, for example `postgres://postgres@127.0.0.1:5432/tedix`.
- **A PostgreSQL 17 installation:** set `TEDIX_LOCAL_POSTGRES_DIR` to the folder
  that holds `bin/postgres`. Tedix starts its own server from it.

### Run two at once

Use a separate checkout for the second one and choose unused ports. The
defaults are `8790`, `3030` and `3000`.

```bash
TEDIX_LOCAL_API_PORT=8890 TEDIX_LOCAL_OS_PORT=3042 TEDIX_LOCAL_MCP_PORT=3043 bun run-local --demo
```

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

To send photos in workspace chat, set `TEDIX_LOCAL_MODEL_VISION_IDS` to the
comma-separated IDs of the models in `TEDIX_LOCAL_MODEL_IDS` that support
images. Restart Tedix and choose one of these models in the chat. Tedix also
recognizes image support Ollama and LM Studio report for a model.

Tedis use the default model too, unless you choose another one for a tedi.
Mention a tedi in a comment on a file or a task, and it answers there.
It can open that file or task, and suggest changes to a document. The access
rules are the same as in Tedix Cloud: a tedi cannot open files or tasks in a
private workspace that neither it nor its owner has access to.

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

A tedi answers chats and `@` mentions in comments through the same route. A
local copy does not start a tedi's repeating tasks on their day; use Tedix
Cloud for those.

### Use local tools

With model calls on, Home can propose local tool actions for your approval, such
as saving a document.

A coding agent on this computer can use your local tools too, with or without
model calls. Open **Apps → Connect an AI tool**, choose your AI tool and run the
command shown there. It needs no login; its demo token only works on this
computer.

You can also open a workspace app that runs code on the local server.
In the demo with chat enabled, choose a tedi in workspace chat and ask it
a question. Local mode does not run remote tedis or deploy anything.

## Let your coding agent set it up

A coding agent such as Codex or Claude Code can do the local setup for you.
Paste this prompt into it:

```text
Set up Tedix locally from source. Read https://docs.tedix.dev/getting-started
and the README at https://github.com/tedix-hq/tedix, check that Git, Bun and
a supported Node.js are installed and Docker is running, clone the
repository, and run `bun run-local`.
Do not log in to anything or turn on model calls. When Tedix OS is running,
tell me its URL and stop.
```

## Next

- [Give an agent a task and find its result](./learning-paths/first-worker.md).
- Check [release status](./release-status.md) for local and Cloud limits.
- Look up unfamiliar names in [core concepts](./concepts.md).
