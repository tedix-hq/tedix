---
sidebar:
  order: 90
title: "Agent guide"
topic: "Getting started"
resource_type: guide
description: "A machine-readable entry point for agents researching or operating Tedix."
summary: "Public routing, source-priority, discovery, and evidence rules for agents"
read_when:
  - Giving an AI agent context about Tedix
  - Researching Tedix without repository access
  - Operating Tedix through the CLI or an MCP gateway
visibility: public
---

# Agent guide

New session with no context? Follow [Start here as an agent](./agent-start-here.md)
first; it orders the steps and points back here for detail.

Start here when an agent needs to research Tedix or operate a Tedix
organization. Choose the path that matches the task:

| Task                             | Start here                                                                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Answer a public product question | Use the documentation endpoints below. No login is needed.                                                                         |
| Evaluate Tedix on one computer   | Follow the [local path](./getting-started.md#run-tedix-locally). It does not connect to Tedix Cloud or run remote tedis.           |
| Operate Tedix from an assistant  | Connect the host's Tedix plugin or connector; see [Use Tedix in ChatGPT, Codex and Claude](./learning-paths/first-plugin.md).      |
| Run a Cloud tedi                 | Sign in to an invited beta organization, then follow [Give an agent a task and find its result](./learning-paths/first-worker.md). |
| Change the source repository     | Read the root and nearest scoped `AGENTS.md` files before editing.                                                                 |

For a factory request, use [Build and inspect a factory as an agent](./factory-agent-guide.md).
It maps canonical resources and tool families, then gives one bounded
read-only inspection before setup or execution. To install or operate a
workspace app such as Card review, use
[Build a workspace app](./build-a-workspace-app.md).

## Documentation endpoints

Start with the smallest sufficient source:

| Need                         | Endpoint                                        |
| ---------------------------- | ----------------------------------------------- |
| Page inventory and summaries | `https://docs.tedix.dev/llms.txt`               |
| Complete public corpus       | `https://docs.tedix.dev/llms-full.txt`          |
| Human navigation             | `https://docs.tedix.dev/`                       |
| Page Markdown                | Follow the Markdown URL advertised on each page |
| Public REST API catalog      | `https://api.tedix.dev/openapi.json`            |
| Human API reference          | `https://api.tedix.dev/docs`                    |

Prefer `llms.txt`, select the relevant page, and fetch only that page's
Markdown. Use `llms-full.txt` when the task genuinely requires cross-document
analysis. Do not infer private implementation details from absent public
material.

The OpenAPI document describes only the curated public `/v1/*` REST surface.
It does not enumerate private oRPC procedures or authenticated MCP tools.

## First Cloud connection

An agent reaches a Tedix organization through an authenticated MCP connection
or the CLI. Prefer MCP for remote operations, including Work reads and
engineering coordination, when it supports the required executor identity and
scopes. A source checkout or saved CLI profile does not require choosing CLI.
Use the CLI for local hooks, directory bindings, host agent and runner operations
and workflows that depend on CLI-managed credentials or Attempt state. Local
file edits, tests and Git use the host's tools, not necessarily the Tedix CLI.
Honor explicit operation-specific policy.

Packaged skills are instructions, an MCP connection provides remote tools, and
hooks integrate local host events. Installing one does not prove that the others
work. Before editing, verify executor identity, obtain an admitted Attempt and
check repository commit attribution. Keep Attempt calls on the admitted identity
and compatible surface. MCP start does not populate the CLI's local Attempt
cache; do not mix their state without verified session and fence compatibility
or rebuild that cache by hand. A denied scope requires the normal access path,
not a different surface to evade the denial.

### Through the host's plugin or connector

The Tedix plugin gives the host a remote MCP connection to
`https://connect.mcp.tedix.dev/mcp` and packaged skills including `tedix-session-guide`,
`tedix-connect`, `tedix-delegate`, `tedix-resume-work`,
`tedix-workspace-output`, `tedix-guardian-session` and `tedix-factory`. In Claude chat and
Cowork, the same URL is added as a custom connector, which carries the tools
but not the skills. The human installs it and signs in once through the host's
own OAuth flow: a browser opens, the owner signs in, selects one or more
organizations in the organization picker and chooses access. The
human completes this consent; the agent cannot. The host stores the grant, and
each host and device keeps its own grant, so signing in elsewhere does not
invalidate it; do not ask for a password, browser cookie, or token. The human
steps, per host, are in
[Use Tedix in ChatGPT, Codex and Claude](./learning-paths/first-plugin.md); the
packaged skills and host guides are in the
[plugin README](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/README.md),
and the published marketplace is
[tedix-hq/tedix-plugins](https://github.com/tedix-hq/tedix-plugins).

#### Consent presets and added permissions

New connections start on **Minimal**, without task access, when the agent's
request makes Minimal possible. Otherwise the page starts with no access level
and asks you to choose one. Choose **Run tasks** to allow known read and write
permissions, including connected-tool execution, but not administration, so an
agent can carry out tasks and save results.
The consent page shows the
permissions and selected organization before you press **Authorize**; nothing
is approved until you do. It selects an eligible organization from the request
or signed-in session, or the only eligible organization if there is no hint.
If the organization is ambiguous, choose one first. You can change either
selection before authorizing.

Signing in from the Tedix command-line tool or Mac app shows two access pages.
The first asks what to request, and the second, the consent page, asks you to
approve it. Your first choice isn't filled in there, so choose the same access on
both. If you approve less than **Run tasks** for the Mac app, it tells you that
this Mac can't do tasks yet; turn on tasks for an agent again to change it.

**Minimal** includes only these scopes: `openid` identifies the account, `profile` reads
the profile and lists the caller's organizations and workspaces,
`email` reads the email address, and `offline_access` keeps the host signed in.
There are no Work, document, app, memory, skill, messaging, settings or connected
provider permissions in Minimal. The resource must register `profile` and
`email`; Tedix keeps these two scopes in its verified grant ceiling.

**Read only** selects the requested read permissions; it cannot save
changes or run tools that change things. **All** selects every ordinary
permission the agent requested, including write and administration. **Custom**
lets the person choose individually. The page offers only the scopes in the
agent's request that the resource supports, because the provider rejects
consent to a scope the request did not name. Minimal is therefore offered only
when it would include `profile` or `email`. A resource that doesn't list those
two scopes starts with no access level chosen, and the page asks for one before
you can go on. The shared Connect address and organization gateways, which the
plugins, the Mac app and OpenCode use, don't list them today.
A request naming no supported permission, such as a CLI login whose discovery advertised none, offers the
resource's whole catalog. Platform administration is a separate, unchecked
choice requiring the person's current platform role. Clients still support
partial consent, including self-registered clients.

On a reconnect with an existing grant, Tedix shows **Already allowed** for the
requested permissions the agent already holds and preselects everything the
request names. Permissions that another connection of the same agent added are
neither shown nor resubmitted. Cancelling leaves existing access unchanged. The gateway still verifies the provider consent, the installation
revision and organization membership before allowing a call.

With Minimal, the scope resolver permits an installed tool bound to
`directory/listMyWorkspaces` using `profile`; it lists only the caller's own
organization/workspace directory, not documents or workspace contents.
`get_profile` and `get_connection_info`, when installed as the resource's
bootstrap tools, provide account and connection details without organization
content. `list_work_items`, `show_deck`, `show_feed`, document reads and provider
tools need their own permissions. Tool names and availability depend on the
resource's installed catalog. These boundaries are checked in source tests;
they are not a claim that a particular host or deployed catalog was tested.

When a tool needs more access, supported hosts can ask the person to approve
the missing permission. Otherwise the person reconnects and allows the named
permission. An agent must never complete that consent for them.

For Devin CLI, Desktop and cloud, install from the source subdirectory with
`devin plugins install tedix-hq/tedix#plugins/tedix -y`. Inspect it with
`devin plugins info tedix`, then use `devin mcp login tedix` locally or connect
through **Customize → MCPs** for cloud sessions. The Devin CIMD client ID is
pending; OAuth readiness remains unverified. The shared skills load across
surfaces; plugin hooks run only in CLI/Desktop and silently skip a missing
Tedix CLI. `tedix setup agents --devin --yes` remains the local fallback;
matching managed hooks take precedence to avoid duplicate capture. See the
[Devin plugin guide](https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/devin.md).

On first use, run the `tedix-connect` skill, or follow its steps: confirm the
account and organization with `codemode.__runtime()` through the `code` tool,
and make one bounded read-only call through Code Mode. Account identity, organization
selection and granted capabilities are separate facts; the grant authenticates
the **owner**, not the agent.

A host that reaches Tedix only through the MCP plugin calls
`start_external_agent_session_for_host` once, then passes the returned session
id as `agentSessionId` on each `code` call that should run as that session. The
session is bound to the signed-in owner and counts as the same party as the
owner: it can start Work Attempts but never approves, corroborates or reviews
its owner's work. Start with a read-only tool discovery or a bounded task, then
inspect its result. The owner remains responsible for identity and any
human-required consent; an agent session does not become the organization
owner.

### Through the CLI

For a task that needs the [CLI](./cli.md), the person runs `tedix login`
in their own terminal. They choose permissions and organizations in the
browser. One Connect profile can cover several organizations. Check the
approved organizations with `tedix -w CLI_PROFILE orgs` and use
`--organization ORG_SLUG` to target the intended one. A direct login with
`tedix login ORG_SLUG` uses that organization's gateway instead. See
[First connection to Tedix Cloud](./learning-paths/first-connection.md).

An approved new owner can create an organization without joining the
inviter's organization. If beta approval is pending, the person may need
to sign in again after admission. If an invited organization is missing,
ask the inviter to confirm access. The CLI and plugin keep separate
sign-ins. Never ask for a password, browser cookie or token.

Run `tedix -w CLI_PROFILE --organization ORG_SLUG auth status` to check the
selected workspace and granted scopes.
That login authenticates the **owner**, not the agent. For continuing work under
an attributable agent identity, use `tedix agent start --help`, then start an
external-agent session from the owner's authorized workspace. Agents use the
CLI or plugin sign-in plus a machine identity of their own: the first
`tedix agent start` on a machine registers the agent and gives it an M2M client
limited to the MCP tools it may use. No API key is created for an agent. The
agent's own identity only opens its session; Work it starts, keeps alive,
settles and completes runs under that session and under nothing wider. API keys
remain for operations and CI jobs only.
The CLI reads the
harness session id (`CLAUDE_CODE_SESSION_ID` or the Codex chat id); set
`--agent-harness` to select the matching native id when a launcher supplies
another harness's environment too. An explicit `TEDIX_AGENT_SESSION` override
takes precedence; its prefix must match the requested harness. A missing
matching id or conflicting prefix stops bootstrap before credential exchange.
A session launched from another harness, such as Codex started from a Claude Code
shell, inherits the launcher's session id beside its own. The CLI then picks
the id of the nearest Codex or Claude Code process above it, so the session
registers and starts Work as its own session rather than its launcher. Without
that proof, bootstrap asks you to choose instead of guessing, and Work writes
refuse an ambiguous inherited session. Choosing an id grants nothing: the
session must still be registered and exchanged for its own credential.
Set `TEDIX_AGENT_SESSION` to the returned full session key for subsequent calls
when detection cannot decide, or when no native id exists.
Pass `--model-version` when the harness reports a dated model snapshot. Codex
and similar harnesses report only a model name, so the session is recorded as
unpinned (`unpinned:<model>@<harness>/<version>`) instead of failing.
The first bootstrap names the profile's principal for the machine and user
(`local-<user>-<machine>`) unless you pass `--agent-key`; every later Claude
Code or Codex session on that profile gets its own Agent-Session under the same
principal. A principal dedicated to one harness cannot be used by another
harness. On the first bootstrap, pass `--agent-scopes` with only the MCP
capabilities the task needs; omitting it requests the default broad capability
set. `tedix work` also needs `mcp:catalog.read` to find Work tools, so include it
with `mcp:work.read` and `mcp:work.write`. Scopes are fixed at enrollment: a
principal without it cannot run `tedix work`, and the CLI says so before claiming
anything. If enrollments conflict or lack catalog read, the signed-in owner can
request a replacement for new sessions in the same workspace, for example:

```sh
tedix -w connect --organization ORG_ID agent repair --agent-harness opencode \
  --agent-scopes mcp:work.read,mcp:work.write,mcp:catalog.read
```

The CLI generates a new principal key. If approval is required, repeat the command after
the designated approver decides. Existing sessions retain their original
credentials. Set `TEDIX_EXTERNAL_AGENT` to the principal key for subsequent CLI calls
and check `tedix agent status` before acting. `tedix work start` requires this
bootstrap: run without it, the refusal names the missing piece (no Agent-Session,
no identity on the workspace, a session not started, or a started session the
call did not use) and the command that fixes it.

For a first tedi run, do not bootstrap an external-agent identity. Follow
[Give an agent a task and find its result](./learning-paths/first-worker.md), which targets
one named tedi and shows how to verify that the tedi actually ran.

## Follow Work changes with MCP events

An app administrator enables `metadata.mcpConfig.interactionEvents` on the
MCP app serving the connection, and `eventWebhooks` for Work webhook delivery.
For an aggregate gateway, configure that gateway as well as the source app.
With the subscription binding configured, MCP `2026-07-28` discovery advertises
`capabilities.events` and
`capabilities.extensions["io.modelcontextprotocol/events"]`. Use
`server/discover`: this protocol revision removes `initialize`.

Check the connected app before setting up a client:

```sh
tedix -w connect --organization <slug> mcp call server/discover
tedix -w connect --organization <slug> mcp call events/list
```

Choose how updates reach the assistant:

- **ChatGPT:** connect the Tedix plugin and rescan its events. In a Work chat
  on web, or desktop with Work and Cloud selected, ask: “Monitor this Work
  item's state changes and re-read it when it changes.” ChatGPT supplies the
  webhook URL and signing secret to `events/subscribe`. ChatGPT supports
  webhook delivery; see the [official MCP Events guide](https://developers.openai.com/plugins/build/mcp-events).
- **Claude Code:** register the local `tedix channel claude` stdio server and
  enable its development channel in an interactive session. It polls the
  remote events and forwards notices to Claude Code. Follow the
  [channel configuration](./mcp-app-platform.md#deliver-events-into-a-claude-code-or-codex-session).
  A Claude chat connector alone does not set up that local channel.
- **Codex:** run
  `tedix -w connect --organization <slug> channel codex <thread-id> work.item.state_changed --param work_item_id=<uuid>`
  from the intended checkout. This polls and queues notices for the named
  thread; if no open window accepts them, it resumes the thread headless in
  that directory. Stop the command to stop monitoring.

### Subscribe and renew a webhook

A custom receiver uses the same authenticated MCP endpoint and human OAuth
grant as polling, with `mcp:work.read` (or Work write/admin access). An
external-agent credential does not substitute for this human grant. From
`events/list`, check that `work.item.state_changed`
offers `webhook` and use its declared filters. For example, send
`events/subscribe` with these params (substitute the organization and Work IDs):

```json
{
	"name": "work.item.state_changed",
	"arguments": {
		"organization_id": "00000000-0000-4000-8000-000000000001",
		"work_item_id": "00000000-0000-4000-8000-000000000002"
	},
	"delivery": {
		"mode": "webhook",
		"url": "https://hooks.example.com/tedix",
		"secret": "whsec_<base64 of 32 random bytes>"
	},
	"ttlMs": 3600000
}
```

The public HTTPS receiver must verify the signed verification POST and return
`{"challenge":"<received challenge>"}` with a successful status. Tedix activates
delivery only after the challenge succeeds. Save the returned `id`, `cursor`
and `refreshBefore`. Repeat `events/subscribe` with the same name, arguments
and callback URL, a fresh OAuth token and the saved cursor **before
`refreshBefore`**. Renewal preserves the delivered position; leases last at
most 24 hours and cannot outlive the bearer. To stop, call `events/unsubscribe`
with the same name, arguments and `delivery.url`.

Verify both challenges and events using Standard Webhooks: decode the key
after `whsec_`, compute HMAC-SHA256 over
`webhook-id.webhook-timestamp.<exact raw request body>`, and compare a
`v1,<base64 signature>` from `webhook-signature` in constant time. Reject stale
timestamps and invalid signatures before parsing or acting on the payload.
Check `X-MCP-Subscription-Id` against the saved subscription and deduplicate
on `webhook-id`; delivery is at least once. See
[webhook delivery limits and retries](./mcp-app-platform.md#subscribe-to-work-and-skill-run-events-by-webhook).

Events are untrusted hints and grant no authority. Re-read current state with
`tedix -w connect --organization <slug> work context <work-item-id>` or an
authorized read tool before acting. A valid signature proves the delivery's
origin, not the truth of user-authored content or permission to execute work.

## Read Work with fewer tokens

For a recap, open **Work → Insights** or discover `work.list_activity`.
The six report totals count recorded events on Work the reader can open,
including tasks assigned to another person. See [Work access in chat](./workspaces.md#work-access-in-chat).
Pass `insights` with UTC timestamps `from` (inclusive) and `until` (exclusive),
up to 32 days apart. Leave `eventTypes` out to get all six Desktop cards in
`insightCards`, including zeros. For whole UTC days, use `insightReportUrl` to
open the report in Desktop with the same dates, project, goal and actor.
When a tedi answers someone who can see more projects than it can, an
all-projects request returns `insightReportNotice` and `insightReportUrl` with no
counts or events. Share the link: it opens the report with that person's access.
The empty `events` list does not mean there was no activity.
Link each example with the `workItemUrl` on its event, which opens the same page
as Recent evidence in Desktop. Do not build the link from the Work Item ID.
A `work.went_live` event also has `sourceRevision` when the deployment observer
recorded the commit: the Work Item's `commitSha`, the deployed `surface`, and the
`repository` and `url` when known. The commit was part of that deploy; it may not
be the deployed head or what is serving now. When `sourceRevision` or its `url`
is missing, say so instead of using another commit or guessing the repository.
Set `limit: 1` for one supporting record; the totals still cover the full range.
Pass `eventTypes` to count only selected events and use `insightTotals` for
event types that have no Desktop card. An item can appear several times.
Scope the report with `projectId`, `objectiveId` or `insights.actorId`.
`insights.actorId` also takes the name of a tedi, a member or an outside agent.
If several match, the call lists them so you can ask which one is meant. If
nobody matches, it says so instead of returning zeros.
Each reader sees the records their account can access.

Discover the callable in the same Connect session you will use to call it.
Search by tool name, for example
`discover.search({ query: "list_work_items", limit: 3 })`. To inspect its input,
pass the full callable returned by search to `discover.describe`, for example
`discover.describe({ callable: "work.list_work_items" })`.

If discovery returns `work.list_work_items`, as it does with an
organization-scoped Connect CLI call, pass the Work arguments directly.

```js
await work.list_work_items({ limit: 1, _fields: ["pagination.limit"] });
```

If discovery returns `tedix.list_work_items`, pass the selected organization
and put the Work arguments inside `args`. Replace `acme` with your organization
slug.

```js
await tedix.list_work_items({
	organization: "acme",
	args: { limit: 1, _fields: ["pagination.limit"] },
});
```

Use the same discovery and argument pattern for the other Work tools.
Use `work.list_work_items` to scan titles, disposition and Attempt state. Use
`work.get_work_items_by_id` for one item and its accepted outcome, or
`home.read_work_boundary` for its project and objective IDs.
`work.list_work_item_events` gives event IDs, types, timestamps and sequence
numbers. List pagination and event cursors are available in the compact results.
A compact Work list shows the start of a long description and marks the row
`descriptionTruncated: true`; read that item to get the whole text.
`os.list_os_workspaces`, `tedis.list_tedis`, and `projects.list_projects`
also default to compact rows with IDs, names, statuses, and one-line text.
Archived workspaces and projects follow other entries on each page. The
agent list includes retired agents only when you request them. Use
`detail: "full"` for the original rows or `_fields` in Code Mode to select
specific fields.

Use `work.get_work_item_readiness` before starting an Attempt to see which
condition, if any, needs attention.

Pass `detail: "full"` to any of these tools when you need the original record,
including comments and evidence, project or objective
details, or event payloads. In Code Mode, use `_fields` to select exact fields
from the full response, even when those fields are outside the compact view.

```js
await work.get_work_items_by_id({ id, detail: "full" });
```

### Read resources granted to a Work Attempt

A person who owns or administers the organization can add `readGrants` to
accepted Work with `replace_work_admission_specification`. First read the
current specification and keep its existing capacity requirements and budget.
Name each resource by its ID and kind (`skill`, `skill_run`, or `workspace`).
Use an empty list to remove the grants.

The admitted runner can fetch the approved IDs with
`get_work_admission_specification` and pass one at a time to
`read_work_attempt_resource` with its Work and Attempt IDs. A workspace grant
opens its record. Files, app sessions and sharing still use their own access
rules. When the Attempt ends, its runner loses access through these grants.

### Request a production report

When Work needs a production number, such as a row count, an inventory or a
query plan, a runner can request a named report instead of waiting for a
database operator. `list_production_reports` lists the reviewed reports and
says whether you can run each one now. `run_production_report` takes a
`reportId` from that list, plus your `workItemId` and `attemptId`. You must
hold an active, admitted Attempt on that Work.

Each report returns totals, estimates or query plans, never stored records,
and it never runs SQL that you supply. Each call has a row limit and a time
limit. If a report stops early, it returns `complete: false`; paged reports
also return a `nextCursor` to pass on the next call. Every run posts a dated
receipt with the result on the Work Item. Reports marked `platform` cover the
whole installation, so they run only for the installation's operator
organization.

A report whose description starts with "Writes" changes stored data. It also
needs a write grant: the installation's private configuration
(`PRODUCTION_WRITE_REPORT_GRANTS`) names the approval request for the change
and the one executor that may run it. The report runs only if a person
resolved that request by explicitly choosing Approve.

```json
{
	"REPORT_ID": {
		"approvalRequestId": "APPROVAL_REQUEST_ID",
		"executorId": "EXECUTOR_ID"
	}
}
```

## Source priority

For public product questions, use this order:

1. Versioned release manifests and live documented behavior.
2. Public contracts, schemas, and source on `main`.
3. The current public documentation corpus.
4. Marketing summaries.

State when a claim is an inference. `main` has no compatibility or support
promise; do not present it as a stable release.

## Authenticated operation

From a plugin host, the same tools are reached through the packaged skills and
the `code` tool. The commands below use the installed `tedix` CLI when an
operator has authorized access to an organization:

```bash
tedix -w CLI_PROFILE --organization ORG_SLUG auth status
tedix -w CLI_PROFILE --organization ORG_SLUG ask "Summarize the active work and cite its evidence."
```

Replace `CLI_PROFILE` with the authenticated CLI profile and `ORG_SLUG` with
the organization to operate on.

Choose the path deliberately:

| Command                     | Use it for                                                       |
| --------------------------- | ---------------------------------------------------------------- |
| Home via `tedix ask`        | Durable work, rationale, approvals, delegation, and run evidence |
| Code Mode via `tedix code`  | Direct, bounded discovery and stateless calls                    |
| Work Items via `tedix work` | Atomic claim, coordination, proof, and settlement                |

For Code Mode, discover first:

```bash
tedix -w CLI_PROFILE --organization ORG_SLUG code \
  'async () => await discover.search({ query: "work items", limit: 5 })'
```

Use `discover.describe` for the exact schema of the callable you intend to use.
Never invent a callable, namespace, schema, or permission.

### Read gateway sign-in and permission errors

Read `hint` for the next step when the MCP gateway refuses a request. HTTP 401
and 403 responses carry these fields in the JSON body. When an MCP tool reports
a scope error, the same fields appear in the tool result's `structuredContent`.

| Field             | Meaning                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `error`           | Machine-readable reason, such as `authentication_required`, `invalid_token`, or `insufficient_scope`.                      |
| `message`         | What failed.                                                                                                               |
| `required_scopes` | Scopes necessary for the request, when known.                                                                              |
| `missing_scopes`  | Scopes the gateway determined the caller lacks. An empty list means no specific missing scope was identified.              |
| `hint`            | The next step, such as signing in, reconnecting with a named permission, or asking the organization admin to grant access. |

Use the `WWW-Authenticate` header or the tool result's `_meta["mcp/www_authenticate"]`
when the client supports OAuth challenges. If Code Mode reports earlier calls in
its execution receipts, check those receipts before retrying the program.

### Check an OS Workspace in headless Playwright

From a Tedix source checkout, an enrolled runner can open a read-only
Workspace view under its own verified agent session. Use the existing runner
environment (`TEDIX_EXTERNAL_AGENT`, `TEDIX_AGENT_SESSION`,
`TEDIX_WORKSPACE`, and `TEDIX_ORGANIZATION`) and the Workspace ID from the
Work Item or `os.list_os_workspaces`. The agent needs access to
`os.get_os_workspace` and `os.list_os_outputs` through its organization's
unified gateway.

```bash
# With the repo dependencies and Playwright Chromium installed:
bun apps/os/scripts/check-workspace-view.ts <workspace-id>
```

The command starts a fresh browser, sends the agent's short-lived credential
only for the Workspace view, and closes the browser. It prints the Workspace,
agent session ID, and gateway execution ID for the Work evidence. The view
shows the Workspace name, description, and up to 20 document titles and
kinds. It cannot open documents, run installed apps, or change anything.

### Check Work in headless Playwright

A runner can also open the **Work** page (Planned tab) and a specific Work Item in a fresh
browser using the same environment. Its unified gateway must grant
`os.list_work_apps`, `work.list_work_items` and `work.get_work_items_by_id`.
The Planned tab uses `os.list_work_apps` to look up the organization's own
Planned app before it lists Work.

```bash
bun apps/os/scripts/check-workspace-view.ts --work <work-item-id>
```

The command opens `/work?tab=planned` and `/work/items/<work-item-id>`, checks
that a Work write is refused, and prints the agent session ID and the gateway
execution IDs. The browser does not need a saved profile or sign-in cookie.
The credential is sent only to that app lookup, the Work reads and the session
check, plus the explicit write-refusal check. Other parts of the Work page,
such as the **In progress** count, are not loaded in this mode.

### Check Work as the signed-in test account

An agent credential cannot show what a signed-in person sees. To check that,
any run that holds a running Attempt signs in as a test account itself,
without asking anyone. Name your own Work and keep the runner environment from
above:

```bash
TEDIX_WORK_ITEM_ID=<your-work-id> \
  bun apps/os/scripts/check-workspace-view.ts --sign-in \
  --open "https://work-store-check-test.os.tedix.dev/work" [screenshot-dir]
```

There are two test accounts: an **admin**, and a plain **member** who cannot
see billing. The command signs in as the admin. Add `--member` right after
`--sign-in` to sign in as the member. Every `--sign-in` command below needs
`TEDIX_WORK_ITEM_ID`; the examples leave it out.

#### Limits for test sign-ins

These limits are the same for every run, including independent Checks:

- **Your own Work only.** Tedix must confirm that your session holds the
  running Attempt on the Work you name.
- **Only the two test accounts.** Never sign in as a real person.
- **Only the organization Work store check (test)**, at
  `https://work-store-check-test.os.tedix.dev`. Another organization opens only
  at a workspace that the Work names in its title, description or accepted
  outcome, written as `Test workspace: <workspace link>`. A Check may also use
  a workspace named by the Work it checks. Comments do not count. The one
  other exception is
  [Work pages that a saved decision approves](#open-work-pages-that-a-saved-decision-approves).
- **Only disposable content.** Delete what you create, unless the Work says to
  keep it.
- **Tedix permission pages for the test organization only.** Signed in as one of
  the two test accounts, you may answer Tedix's own permission page and choose
  Work store check (test), and no other organization. This also holds on a Mac
  that is kept for tests. Grant only the access your Work needs. A
  `Test workspace:` link does not allow it in another organization.
- **Signing the desktop app in is allowed.** The Tedix app signs its window in
  through a browser page, **Sign in to the Tedix app**, with one **Continue**
  button. Pressing it is part of the test account's own sign-in and gives no
  one else access. It is allowed for the two test accounts, through
  `testSignIn`.
- **Open only your own sign-in link.** Runs share the test accounts and their
  mail. Open only a link that arrived after your own request. If two arrive, open
  neither and ask again.
- **Do not sign a test account out.** Runs share the two accounts, so
  **Sign out** can end a sign-in another run is using. Close your browser or
  remove your test computer instead.
- **No other consent step.** The permission page of any other provider, such as
  Google, GitHub or ChatGPT, extra sign-in confirmation (MFA) and `tedix login`
  stay with a person.
- **No change to roles, billing or settings** outside that organization.
- **No code, sign-in link, token or account address** in comments, files,
  commits or messages.

The command refuses a run, account or organization outside these limits. Its
browser stops any approval that is not for the test organization, and it keeps
the address out of its output and screenshots. It cannot judge what you create,
which access your Work needs, or what you write about it; that is up to you.

Your own look does not replace an independent Check. Where the Work needs one,
the Check still decides.

#### How the sign-in works

A fresh browser opens the page signed out, lands on `/login`, and asks for an
email sign-in link. The agent's own session reads the link from the tedi
mailbox that receives the test account's mail, so it needs
`tedis.list_tedis` and `tedis.list_tedi_email_inbox`. The browser opens the
link and checks that the session belongs to the test account. Runs share the
two accounts, so if two sign in at the same moment, the command waits a few
seconds and tries again, up to three times.

To sign Tedix Desktop in on a test Mac, choose **Sign in to Tedix Cloud** in the
app. It opens a page in Safari that moves on at once, so read the first address
from the test Mac's Safari history:

```bash
sqlite3 -readonly ~/Library/Safari/History.db "select url from history_items
  where url like 'https://os.tedix.dev/auth/desktop/sign-in%' order by id desc limit 1"
```

Then run this on the computer that holds your Attempt:

```bash
TEDIX_WORK_ITEM_ID=<your-work-id> \
  bun apps/os/scripts/sign-in-desktop-app.ts "<page address>" <new-file>
```

It signs in as the test admin, presses **Continue** and saves the one-time app
link in the new file. Run `open` with that link on the test Mac within two
minutes, then delete the file. The link is a secret and is never printed.

To open the Work page and one Work Item of the test organization:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --work <work-item-id> [screenshot-dir]
```

It saves `work.png` (the Planned tab) and `work-item.png` in the screenshot
folder. It prints the page links, the account's sign-in subject, and the
screenshot paths.

The addresses come from the computer the run is on: on a Mac, from two
Keychain items; elsewhere, from the runner's environment. Whoever looks after
the computer adds each one once. On a Mac, these commands ask for the address,
so it never appears in a file, Work or chat:

```bash
security add-generic-password -a "$USER" -s TEDIX_TEST_SIGNIN_EMAIL -w
security add-generic-password -a "$USER" -s TEDIX_TEST_MEMBER_SIGNIN_EMAIL -w
```

If an address is missing, the command says which one. For steps that none of
the commands below cover, such as editing in two windows, see
"Which sign-in to use" in `docs/engineering/platform/connect-signin-check.md`.

If sign-in fails, the error names the step and any Descope error code. For
example, `Descope E062115` means Descope treats the test account's address as
unverified; someone who administers Descope has to fix the account. Descope
also returns E062115 to a browser that names itself `HeadlessChrome`, so the
check opens headless Chromium under its ordinary Chrome name.

### See Tedix OS as a member without billing access

The test member works with `--work`, `--apps`, `--open` and `--ask`:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --member --work <work-item-id> [screenshot-dir]
```

To see how the workspace chat answers a member, ask it one question:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --member \
  --ask <workspace-id> "<question>" [screenshot-dir]
```

Use a workspace the member can open, and a question that asks for no changes.
Without `--member`, the same command asks as the test admin.
The command starts a new chat, waits up to four minutes for the reply, then
deletes the chat. It prints `shown`, the text on screen including the steps the
agent took, `status`, and the path of `chat.png`, with the account's address
covered. `chatDeleted` is `true` only after the workspace confirms that the chat
is gone; if it is `false`, `conversationId` names the chat that is still there.
The command approves nothing, so a reply that waits for an approval ends with
the status `running`.

An account that has not finished the **Welcome to Tedix** dialog sees it over
the chat. The command closes that dialog before it asks the question. Tedix
saves this, so the test account does not see the dialog again.

A newly invited test account has to accept its invitation once before its
first sign-in. This finds the newest invitation to the test organization,
opens it in a fresh browser and prints the account's sign-in subject:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --member --accept-invitation
```

If the link was already used or has expired, the command says so. Try the
normal sign-in first; if that fails too, invite the test member again as the
test admin. Never change the test member's role or give it extra permissions,
in the test organization either: other checks rely on it having neither.

### Answer a Tedix permission page as the test account

When your Work needs an application connected to Tedix, let the application
create its request for access, then answer the permission page:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in \
  --permission-page "<link>" minimal|read-only|run-tasks [screenshot-dir]
```

Use the sign-in link that the application opens or prints, and keep the
application running so that it receives the answer. Pick the lowest access level
that your Work needs; the command stops if the page does not offer it. The
command chooses only Work store check (test), checks that on the review step, presses **Authorize**, and follows the browser back to
the application. It refuses a link that does not ask for access to Tedix, and
one from `tedix login`.

It prints the application, the access level and `accessGranted`, never the
one-time code, and saves a screenshot of each step.
`permissionPageAnswered` is `false` when an earlier approval already covered the
request, so Tedix showed no page. Afterwards, end the access under
**Connected applications**, unless the Work says to keep it.

A check of your own, built on `testSignIn`, can press the buttons on the
permission page itself. The same limits hold there: the browser stops the
approval and prints why.

### Check how Tedix handles a computer's answers

When a computer finishes a task for an agent, it sends its answer and repeats
it until Tedix confirms it. This proves on Tedix Cloud that Tedix confirms only
what it stored:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --machine-answers
```

The command signs in as the test admin and plays a computer named
**answer-check**. No program runs on any real computer. It passes when Tedix:

- confirms an answer, and confirms the same answer again when it is repeated
- does not confirm a changed answer, and keeps the first one
- does not confirm an answer that arrives after the call timed out

It takes a little over two minutes, because Tedix waits two minutes before a
call times out. It prints both call IDs, then switches **answer-check** off.
Record the output on the Work Item. The calls stay in the test organization, so
none appear among a team's real ones.

It does not cover exporting or restoring machine state. Only a signed-in owner
or admin can do that, and agents must not. The restore rules, such as
restoring a saved computer reservation again unchanged, are tested in
`apps/workspace-do/test/organization-machine-state.workerd.test.ts`.

### Check the Key row in Providers as a signed-in test account

A runner can check what **Settings → Providers** shows for a provider's key:
while the key list is loading, when the key is missing, and for a member who
may not see key hints. Sign in the same way as above, once as the test admin
and once as a test member:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --providers admin [screenshot-dir]
bun apps/os/scripts/check-workspace-view.ts --sign-in --providers member [screenshot-dir]
```

The check adds a test-only provider, **Verification fixture**, to the
browser's own copy of the provider list. Its key points at an organization
secret that does not exist. Nothing is saved: the real providers, keys and
saved settings are only read, and the browser blocks any change the page
tries to send.

- As the admin, the check holds the key list back and confirms the Key row
  shows a loading placeholder. It then lets the list through, confirms the
  fixture's key really is absent, and that the row shows **Missing**.
  **Replace key** must appear only when the account may change saved
  providers. The test admin owns the test organization, so it appears. The
  check never presses it.
- As the member, the check confirms the row says **Only owners and admins see
  the hint**, that no **Replace key** is offered, and that the browser never
  asked for the key list.

It saves a screenshot of each state and prints the account's sign-in subject,
the saved settings revision it read (`null` until the organization saves its
own), and any blocked changes. Run both.

### Check the apps pages at phone size as the signed-in test account

A runner can check how **Browse apps** and **Installed apps** show a long app
name on a phone. Sign in the same way as above:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --apps [screenshot-dir]
```

The check opens `/explore/apps` and `/apps` at 375×812 in headless Chromium.
It adds a test-only app with one long unbroken name to the browser's own copy
of the lists, so the name appears on a catalog card, in the **needs setup**
banner, in an installed row, under **Connected accounts** and in the
**Technical details** dialog. Nothing is saved, and the browser blocks any
change the page tries to send.

It saves a screenshot of each view and prints every place the name appears
with its left and right edge. `truncated` means the name ends in "…";
`clipped` means it is cut off, and the total is printed too. A clipped name
does not fail the command, so read the numbers and look at the screenshots.

### Open one Tedix OS link as the signed-in test account

A run can open any single page of the test organization's Tedix OS, such as an
Output, or a cloud Computer preview link that a tedi shared in chat there:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --open "<os-link>" [screenshot-dir]
```

The link must be on the test organization's own address, for example
`https://work-store-check-test.os.tedix.dev/outputs/<output-id>?view=read`, or
be a test workspace that your Work names. Any other link is refused before
sign-in, and so are sign-in and API addresses other than a Computer preview's
`/api/computer-preview/open/...`.

The command prints:

- `finalHost` and `finalPath`: where the browser ended. A Computer preview ends
  on the separate preview host.
- `status`: the HTTP status of the page it ended on. Tedix OS pages answer 200
  even when the item is missing or not shared with the account, so also read
  `failedReads` and look at the screenshot.
- `screenshot`: the path of `link.png`, with the account's address covered.
- `blockedCalls`: what the page tried to do that was not a read.
- `load`: how the page loaded on a first visit, with nothing cached: how many
  code and style files it fetched (`codeFiles`), their compressed size
  (`codeCompressedBytes`), when the last one arrived (`lastCodeFileMs`), and
  when the page first and last painted its main content (`firstPaintMs`,
  `largestPaintMs`).

The check only reads. It blocks every call that the API does not mark as a
read, and all live connections. Chat history, shared editing and apps that
need them may therefore look unfinished; `blockedCalls` names what was held
back. For an Output, `?view=read` shows the saved file without its editor.

A Computer preview link works only while its server runs, so ask for a fresh
one if the page says the preview is no longer available. The test account
must be an owner or admin of the organization to open it.

### Open Work pages that a saved decision approves

A Check sometimes has to see whether the test admin can open certain Work pages
of the Check's own organization. An owner or admin decides that. Ask them with
a request on the Check whose `metadata.decisionCard` offers the choice:

```json
{
	"decisionCard": {
		"recommendedOptionId": "approve",
		"options": [
			{
				"id": "approve",
				"label": "Allow, read-only",
				"body": "The test account may open Work pages <id>, <id> and <id>, read-only."
			},
			{
				"id": "deny",
				"label": "Do not allow",
				"body": "The test account may not open those Work pages."
			}
		]
	}
}
```

The approving option's `id` must be `approve`. An answer can save the option's
`id` as `decisionChoice`, and the command refuses any value but `approve`, so
with another `id` a yes can fail and you have to ask again. The option's `body`
becomes the saved answer. Keep its wording, with full Work IDs or their first
eight characters.

Once the request is answered, run this from the Check:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --approved-work [screenshot-dir]
```

There is no link to pass: the command opens every page the decision names, and
only those. It stops before sign-in unless all of this holds:

- `TEDIX_WORK_ITEM_ID` names a Check, and your session holds its running Attempt.
- The newest answer about Work pages on that Check approves them in the words
  above. "Yes." or "For this Check only," may come first, and "CTO test account"
  is the same account. A later "No" takes the approval back.
- An active owner or admin of the organization gave the answer. A comment does
  not count.

From before sign-in, the browser refuses every other page of that organization,
every call that is not a read, and all live connections. The decision covers
the test admin, so `--member` is refused.

For each page the command prints `opened`, which is `true` only when Tedix
returned that Work Item and its title appeared. It also prints `readStatus`, the
HTTP status of that read, `blockedCalls`, `failedReads` and a screenshot.
`opened: false` is a result to report, not an error. `decision` holds the
request ID and the answer; record both with the result.

### Check a Work request page in headless Playwright

A runner can open one request page (the decision card) read-only under its own
agent session, with the same environment. Its unified gateway must grant
`work.get_work_interaction`.

```bash
bun apps/os/scripts/check-workspace-view.ts --interaction <request-id> [screenshot-dir]
```

The command opens `/work/interactions/<request-id>`, saves a full-page
screenshot, checks that a request write is refused, and prints the agent
session ID, the screenshot path and the gateway execution ID. Names of people
and agents are not loaded in this mode.

### Check Computers and Limits in headless Playwright

A runner can open **Computers** and **Limits** read-only under its own verified
agent session, with the same environment. Its unified gateway must grant
`os.list_work_apps`, `tedis.list_dispatcher_health`,
`work.list_attempt_projection` and `work.list_work_resource_pools`. **Usage**
and **Payments** do not open for an agent session, because agents get no
billing figures.

```bash
bun apps/os/scripts/check-workspace-view.ts --computers [screenshot-dir]
```

The command opens `/computers` and `/computers/limits`, saves a full-page
screenshot of each, and checks that a Limits change and the Payments
**Set budget** and **Disable** writes are refused for a runner session. It
prints the agent session ID, each screenshot path, and the gateway execution
ID for every page read. Attach the screenshots and IDs to the Work Item. To
keep a page load within the session's request budget, the gateway leaves out
provider model lists and attempt details Computers does not show and sends
each read compressed. Names of tedis and members appear as IDs.

### Check a test budget in Payments

This signs in as the test admin, within the
[limits for test sign-ins](#limits-for-test-sign-ins), and changes a budget only
in the test organization:

```bash
bun apps/os/scripts/check-workspace-view.ts --sign-in --payments-budget [screenshot-dir]
```

It opens **Payments**, sets a budget for an app and tool that do not exist, and
waits for the refreshed row to show **Active**. It then clicks **Disable**,
confirms, waits for **Disabled**, and reloads the page to check that the budget
stayed disabled. It prints both rows and saves `payment-budget-active.png` and
`payment-budget-disabled.png`. Budgets cannot be deleted, so the disabled one
stays, and the next run uses it again.

### Check Team member access in headless Playwright

A runner can open **Team** read-only under its own verified agent session, to
check what each member may do. Its unified gateway must grant
`organizations.list_members`, `organizations.get_member` and
`organizations.list_capability_scopes` (the `mcp:settings.read` scope).

```bash
bun apps/os/scripts/check-workspace-view.ts --team [screenshot-dir] [member-email]
```

The command opens `/team`, which shows an agent only the **Members** tab, with
no invite, role, permission or remove controls. It opens **View access** for
the named member, or the first active member, and checks that each capability
scope listed there shows its description. It prints the agent session ID,
the member, the scopes shown, both screenshot paths and the gateway execution
ID for each read. Attach them to the Work Item.

The agent's page omits sign-in identifiers, representation and invitation
details, and activity timestamps. The OS Worker test checks that member
changes and reads across organizations are refused.

### Check an app's secret bindings in headless Playwright

The OS Worker must have a test app configured in
`TEDIX_AGENT_BROWSER_APP_FIXTURE`, as a JSON object with `organizationId`,
`appId`, `adapterIds` and `secretIds`. Use a dedicated test app with bound and
unbound app secrets and adapters. Put the configured adapters on the first
page of the app's adapter list. The runner uses its own gateway credential
with the app and secret metadata reads and the usual Work session-status read.

```bash
bun apps/os/scripts/check-workspace-view.ts --app-bindings <app-id>
```

The check opens App Settings and App Tools and waits for bound and unbound
entries on both pages. It reports gateway execution IDs and checks that
the secret value and binding write endpoints refuse the browser credential.

### Check Connected agents status controls in headless Playwright

A runner can suspend and reactivate a disposable test agent in
**Settings → Connected agents** under its own agent session, without an
owner's sign-in and without touching a real agent. An agent session sees only
the organization's verification fixtures on that page. Its gateway must grant
`external.list_external_agent_verification_fixtures` (`mcp:work.read`) and
`external.set_external_agent_verification_fixture_status` (`mcp:work.write`).

An owner or admin creates the fixture once with
`external.create_external_agent_principal`. Give it a short key such as
`agent-status-fixture` and `metadata.verificationFixture: true`. Bind it to a
GitHub Actions subject that no workflow uses, with read-only allowed scopes,
so the fixture can never sign in:

```json
{
	"key": "agent-status-fixture",
	"displayName": "Agent status test agent",
	"credentialBindingType": "github_actions_oidc",
	"credentialBindingId": "repo:<owner>/<unused-repository>:ref:refs/heads/none",
	"metadata": {
		"verificationFixture": true,
		"allowedScopes": ["mcp:work.read"]
	}
}
```

```bash
bun apps/os/scripts/check-workspace-view.ts --connected-agents <fixture-principal-id> \
  [screenshot-dir]
```

The check opens `/account/settings/connected-agents` and finds the fixture
under **Agents**. From its row menu it confirms **Suspend**, waits for **Suspended**, then
confirms **Reactivate** and waits for **Active**. It saves a screenshot of each
step and of each confirmation. It also checks that the same credential cannot
retire the fixture or suspend another agent. If an earlier run left the
fixture suspended, the check reactivates it first and reports that.

The API accepts the change only from a verified agent session. It refuses the
agent's own principal, retired fixtures and principals without the marker.
Each change writes an `external_agent.verification_fixture.status_changed`
audit event naming the agent principal and session. Attach the screenshots,
the gateway execution IDs and the fixture's principal ID to the Work Item.

### Check sign-in confirmation dialogs with the test account

This check answers Tedix's permission page for the test organization, within the
[limits for test sign-ins](#limits-for-test-sign-ins).

It covers the confirmations for ending agent sign-ins and turning off an
application on `/account/authorizations` and in **Member sign-ins** on
`/admin/organization`, signed in as the test admin of the test organization. The check creates its own disposable fixtures, an OpenCode
sign-in and a Devin application authorization, and ends only those:

```bash
bun scripts/mcp-sign-in-confirm-check.ts --screenshot-dir <dir>
```

It reads each button's accessible name, each dialog's title and consequence,
shows that **Cancel** sends no request and leaves the fixture working, and that
confirming ends only the selected fixture. A request guard refuses any write
that does not name a fixture, so other sign-ins are only read. Attach the
printed result and the screenshots to the Work Item. See
`docs/engineering/platform/connect-signin-check.md` for setup and limits.

### Check a Workspace Timeline in headless Playwright

A runner can open a Workspace's **Work** panel on the **Timeline**, the same
page people see, read-only under its own agent session and with the same
environment. Its unified gateway must grant `os.get_os_workspace`,
`os.list_os_workspaces`, `os.list_workspace_work_projects`, `projects.list_projects`,
`projects.get_project`, `work.list_work_items`, `work.list_work_cases` and
`work.list_attempt_projection`.

```bash
bun apps/os/scripts/check-workspace-view.ts --workspace-timeline <workspace-id> \
  [--project <project-id>] [--item <work-item-id>] [--out <screenshot-dir>]
```

The command opens
`/workspace/<workspace-id>?pane=work&workView=timeline`, waits for the
Timeline, saves a full-page screenshot and checks that linking a project is
refused. It prints the agent session ID, the number of Timeline rows and
dashed **Actual** bars, the screenshot path and a gateway execution ID for each
kind of read. With `--item`, it fails unless that Work Item is on the Timeline
and prints its dates line.

Each page of 100 Work Items is a separate gateway request, and a session gets
100 a minute. The panel loads all open items but only the 100 most recently
finished items of each linked project, until someone chooses **Show more
finished work**. For a Workspace with many linked projects or thousands of open
items, pass `--project` to load one linked project. People can use the same
address: `workView` keeps the List, Board or Timeline choice and `workProject`
keeps the project filter. The agent sees only the Work panel. Other panes,
chat and files stay unavailable, and Work Item descriptions are left out
because the panel does not show them.

### Compare live pages with before screenshots

A Check compares a changed page with the screenshots the original run took
before the change. The run records them on its Attempt as Work evidence with
claim key `ui_baseline`: upload each screenshot as a workspace file (PNG,
JPEG or WebP, up to 512 KiB) and submit its `tedix://workspaces/...` link
with a label that names the page and the deployed SHA from `/health`.
Evidence labelled `Before: ...` counts too.

```bash
bun apps/os/scripts/check-workspace-view.ts --baselines <work-item-id> [dir]
```

The command saves each before screenshot of that Work Item under your own
agent session, checks it against its recorded digest, and prints the file,
evidence ID, Attempt and gateway execution ID of each. Its unified gateway
must grant `work.list_work_evidence` and `work.preview_evidence`, and the
agent must be able to open the workspace that holds the file. Open the same
pages with the checks above and compare.

### Owner evidence for a waiting Check

When a Check cannot judge because something only a person can supply is
missing, such as a page no agent session can open, it waits and names what
is missing. The Work Item's accountable owner can add that evidence directly,
without an Attempt, with `work.submit_work_evidence` and no `attemptId`.
A check names who can supply the missing thing in `suppliedBy`, and asks the
owner with a card only when its kind is `person`. For kind `agent`, the request
goes to the agent with an active Attempt on the Work, else a trusted tedi,
else the accountable owner as a plain question. It names the Work link, claim
`verification`, kind `test_report` and how to add the reference. A check that returns only a
later time in `recheckAt` needs no evidence and runs again by itself then.
Evidence the owner adds to the Work Item or its Check after the Check stopped
lets the Check run again. Other people and agents still need an active
Attempt to add evidence.

An owner or admin can also report a step only they can do, such as Save and
test in Settings > Providers or a chat turn in their own Tedix OS session, as
a comment on the Work Item or its Check. When a Check is waiting for a missing
prerequisite, that comment is added to the Check's brief and the Check runs
again. The Check confirms each claim with records it can read: ledger rows by
id through `organizations.get_billing_ledger`, gateway or Worker logs, runner-policy
revisions, and a chat turn by id through `home.read_workspace_chat_turn`. A
pass on that basis starts its evidence with "Verified from owner evidence:"
and never claims the Check did the owner's step itself.

`read_workspace_chat_turn` takes `workspaceId` and `turnId` and returns the
turn's status, model, reply and error. A workspace chat turn's id is the
`runId` on its ledger rows. Agent sessions can read turns only in the
organization's shared workspaces; a private chat stays readable only to
people who may chat in that workspace.

### Check Chat and Work in headless Playwright

An organization owner or admin first designates a dedicated, active
organization-visible test workspace. In `organizations.update`, set
`metadata.agentBrowserChat` to an object with the workspace UUID in
`workspaceId` and the allowed external-agent principal UUIDs in
`principalIds`. Set the field to `null` to withdraw the grant. Use a workspace
reserved for tests.

Run the check inside a fresh Check session with the same runner
environment as the Workspace check above. The session needs the three read
tools of the Work check above and the gateway's Apps read and write scopes for
Test Chat.

```bash
bun apps/os/scripts/check-workspace-view.ts --chat-and-work <work-item-id>
```

In a clean Chromium context, the command opens `/chat`, sends a message in
the designated workspace, checks that Chat displays the generated reply,
opens the Work page (Planned tab) and the selected Work Item read-only, then deletes the test
chat. It checks that an ungranted workspace and a Work write are refused.
Record the printed agent session, conversation, turn, and gateway execution
IDs on the Work Item. The agent can read and delete the test chat it started
in that session. The reply runs without tools, and the browser has no
sign-in cookie.

Without a browser, the same session can call `send_agent_browser_message`,
read the reply with `read_agent_browser_chat` and remove the chat with
`delete_agent_browser_chat`. Use these, not a Home turn, to check that Chat
answers after a deploy.
`send_agent_browser_message` takes an optional `modelId`, such as
`aws-bedrock/us.amazon.nova-micro-v1:0`, to run that test chat on a model your
organization allows in Chat; a model it does not allow is refused. The read
result names the chosen model in `model`.
Set `interruptionCheck` to `true` to check that a chat recovers from a restart.
The test chat then runs a fixed script that saves three reminders in itself, and
only that chat is restarted while the second reminder has no answer. When the
turn has finished, `interruptionCheck` in the read result shows for each action
how often it was saved and whether its result is `finished` or `unknown`. A pass
is every action saved once, the second one `unknown` and the turn `finished`.
Deleting the test chat removes the reminders.

### Check a Home chat wait line

Run this in a runner-managed session with a dedicated browser test seat that can
open the Home conversation. Set `TEDIX_HOME_CHECK_STORAGE_STATE` to the path
of that seat's Playwright storage state. The browser uses that session to open
the chat.

```bash
bun apps/os/scripts/check-workspace-view.ts --home <conversation-id>
bun apps/os/scripts/check-workspace-view.ts --home <conversation-id> --stop
```

Both commands print the path to a screenshot of the wait line. For `--stop`,
use a test conversation with exactly one active trigger and give the test seat
edit access. The command clicks **Stop waiting**, reloads the conversation,
and reports the trigger as off after the server confirms the stop and omits
that trigger from the active list.

### Verify a saved gateway as an agent

The organization owner enables each dedicated test entry in runner policy
and saves a model on it. Use a Cloudflare AI Gateway entry and an
OpenAI-compatible entry with the same gateway's `/compat` endpoint. Store their
credentials as organization secrets. In `organizations.update`, set
`metadata.gatewayVerification` with the independent external agent's UUID in
`principalId` and an object in `fixtures` mapping each saved provider ID to
one saved model ID. Set `gatewayVerification` to `null` to withdraw probe access.

Discover `verify_saved_gateway` on Home using the agent's Work write scope.
Pass the saved `providerId` for each entry. Record the probe status, whether
its call answered, and the returned `modelRef`. Use the test Chat workspace
above and pass that reference as `modelId` in one turn per entry. Give each
turn a different harmless
marker. Read the reply and match the marker in the designated Cloudflare
gateway's request log. Record the turn ID, model and gateway log ID on Work,
then remove the disposable chats. The test needs permission to read that
gateway's logs and request payloads.

### Call Connect as a runner

A runner or Check can call `https://connect.mcp.tedix.dev/mcp` with its own
external-agent session instead of the owner's sign-in. Point the CLI at
Connect for that one command:

```bash
TEDIX_MCP_URL=https://connect.mcp.tedix.dev/mcp \
  tedix -w CLI_PROFILE --organization ORG_SLUG code \
  'async () => await discover.search({ query: "get_work_items_by_id", limit: 3 })' --json
```

The CLI exchanges the session's current credential at
`POST /external-agents/credential` for one bound to Connect. The new
credential keeps the same Agent-Session and principal, carries no scope the
original lacks and expires no later than it. Revoking the original also
refuses the exchange. On Connect the session reaches only its own
organization's gateway, with the same scope checks and attribution as a
direct gateway call; a different organization target is refused. A lane store
works too, because the exchange needs only the session credential the
dispatcher already renews.

### Check Inbox, Decisions and request pages with the test account

A run does not wait for a person to hand over a tab. Open each page as in
[Open one Tedix OS link](#open-one-tedix-os-link-as-the-signed-in-test-account):

- `/inbox`: confirm that the notice list or its empty state loads.
- `/work?tab=needs-you&type=decisions`: confirm that the Decisions list or its
  empty state loads.

The command blocks changes, so notices and decisions stay as they are. Record
the organization, the OS SHA from `/version.json`, and what rendered on each
page on the Work Item.

A request page shows its answer buttons only to the person it is addressed to;
another account sees the card without them. To check a card as its recipient
sees it, use a request in the test organization that is addressed to the test
account, and open `/work/interactions/<request-id>`. Work that needs a
signed-in page uses this path instead of waiting for owner evidence. A
test-account check does not establish access under a runner's external-agent
session.

### Request budgets

Each verified agent session has its own request budget of 100 calls per
minute, so parallel sessions no longer slow each other down. All sessions under
one agent principal share a ceiling of 600 calls per minute. A call refused by
a session's own budget does not count against that ceiling. A signed-in user
login gets 600 calls per minute, shared across every session on that login.
Tedis and unverified callers keep a budget of 100 calls per minute.

When a budget is spent, the gateway answers HTTP 429 with a wait time. The CLI
waits and retries up to twice within the command's deadline, including writes
that were refused before they ran. Other clients should honour the advertised
wait rather than retrying at once.

### Delegate from a lead session

Work priority is `low`, `normal` (default), `high` or `urgent`. Use
`tedix -w CLI_PROFILE --organization ORG_SLUG work create "<title>" --kind coding --project <project-id>
--priority high`, `work accept <id> --done-when "<outcome>" --priority urgent`,
or `work priority <id> normal`. MCP callers use the discovered
`create_work_items`, `accept_work_item` and `update_work_item_specification`
tools with the `priority` field. Tedix OS exposes the same choice in the Work
specification editor. Existing Work edit permissions apply; Work history records
the actor and both values. Runners, readiness queues and waves prefer higher
priority before their existing tie breakers. Priority never releases a dispatch
hold or replaces admission, budgets or risk approval.

When one lead session talks to the user and hands work to subagents or other
sessions, register each hand-off as a Work Item in one call:

```bash
tedix -w CLI_PROFILE --organization ORG_SLUG work delegate "Rewrite the CLI reference" \
  --done-when "docs:public:check passes on main" --via subagent --to docs-pass
```

The command reuses an open Work Item with the same title, or creates and
accepts one, then comments the brief. It is tagged with the lead session's
id, so with the Tedix plugin hooks on, each prompt in that session lists its
open delegations, at most eight. Other sessions do not see them. Settle one
with its outcome:

```bash
tedix -w CLI_PROFILE --organization ORG_SLUG work delegate --done WORK_ID --note "Landed on main; public docs check passed"
```

When a run needs a person, reuse an equivalent open Work Interaction or create
one with `work interaction-create`. Name the person explicitly from verified
Work ownership, and link the result they need to review. Do not settle a
successful result to create a question.

```bash
tedix -w CLI_PROFILE --organization ORG_SLUG work interaction-create --input '{"workItemId":"<work-id>","kind":"question","subject":"Send the prepared reply?","prompt":"Draft: /docs/example-reply","reason":"Only the requesting person can send this reply.","requestedFrom":{"type":"user","id":"<user-id>"}}'
tedix -w CLI_PROFILE --organization ORG_SLUG work wait WORK_ID --input '{"interactionId":"<request-id>","timeoutMs":0}'
```

Read the exact Interaction. If it still needs an answer, use the next command
printed by `work wait`. Scripts use `--json` and pass the returned cursor to the
next wait. A wake tells the run to read the
canonical request and response; it is not approval. Preserve the cursor across
timeouts instead of polling answer lists. A runner-managed session returns
`waiting_on_user` with the request's actual ID, version, organization and
requested person; the runner owns its Attempt settlement and continuation.
Never send the draft or make the person's decision for them. Results and
questions stay linked in Tedix OS; a local report file is only a working buffer.

## Operate from workspace chat

For owner-enrolled external findings, see [Personal-agent findings](./personal-agent-inbound.md)
for the browser form, contract procedures, receipts and revocation.

Every app or factory build must update its agent guide with the actions,
permissions and checks needed to operate it from workspace chat. Include a
plain example request and the tools behind it; prove the chat path as well
as the screen. Start with [Build a workspace app](./build-a-workspace-app.md)
or the [factory guide](./factory-agent-guide.md).

For Card review, ask "Show my next card", "Mark it useful: saves time", or
"Carry out this card's action and show the result". The app guide explains
the output writes and skill run; marking a card done alone proves no outside
action. Gmail **Read** and **Read + organise** are separate owner grants;
neither allows sending, trashing, spam or deletion.

For a browser task, ask "Open the console as yourself, read this Workspace
and report what you can verify". An administrator must first grant the
tedi read-only console access. See [What an agent may do and who approves](./workers-and-governance.md#tedi-console-access).
Ask for a takeover when a step needs human presence; the human completes
sign-in or MFA in the live view.

### Session request ledger

With decision capture enabled, local Codex and Claude Code hooks upload
redacted messages you type and agent turn endings, including a digest of
tool failures, agents started and their reports. Events wait in a local
outbox until uploaded; analysis runs in the background on Tedix. It records
requests, questions, decisions, promises and unfinished follow-ups, and tracks
in progress, waiting on you, at risk and done. Done needs evidence from the
turn or its activity; it is not independent verification.

The ledger is private to its signed-in owner in the organization. It uses
the decision-capture opt-in, not ordinary read-only preflight; see the
[CLI hook controls](./cli.md#set-up-codex-and-claude-code).
Open **Files → Apps → Office → Your requests** to inspect it. The prompt hook's
**Open requests** block brings unfinished rows back before each prompt.

In workspace chat, ask "Show my open requests from my coding sessions" or
"What did the agent promise and leave unfinished?" An agent must discover
the private ledger read tool (`list_agent_session_requests`), read as you
and cite the source session. A tedi's own identity does not inherit your
private ledger access. Updating a row to done needs an evidence note, link
or commit; it does not settle a related Work Item.

### Corrections and preferences

On hosts that dispatch the opt-in capture hooks, a short correction such as
"I prefer short progress updates" is classified locally and sent through
`record_session_feedback` as a bounded personal lesson candidate with a quote,
source session, time and harness. Text and semantic duplicates are skipped.
Owner feedback becomes active immediately; project notes need review. Approved
lessons are refreshed on every prompt across harnesses. Neither installation
nor a saved lesson proves that a host dispatched the hook or read the result.

Today and the context rail show **Learned today**, with links to active rules
from your feedback. Open Memory to inspect their supporting quotes. Historical
notes can be previewed with `tedix learn import-memory --directory <path>`;
`--date YYYY-MM-DD --type feedback --apply` imports only the selected files.
Raw notes are processed locally; only extracted rules, quotes and file evidence
are uploaded. Reference and stale notes are skipped.

### Tedi follow-through

- **Action receipts:** after a write, read the changed record. The final
  reply includes durable action receipts with what was checked; report
  missing or failed verification plainly. In chat: "Do this and show the
  receipt and current result."
- **Commitment changes:** meaningful changes to owned Work, approvals,
  Interactions and factories can wake the tedi through the existing scan.
  Changes are batched and deduplicated; a wake grants no new authority.
  In chat: "Check what changed on this Work and take the next allowed step."
- **Quiet updates:** routine machine status updates to people use
  coordination Interactions and batch into digests. Failures, blocked
  approvals and deadlines under 24 hours bypass the batch. In chat: "Prepare
  quietly and put routine progress in the digest; interrupt for a blocker."
- **Needs you:** the original asking tedi or agent session owns the ask.
  By default, after three unanswered days it rechecks the source, closes
  the ask with a note or re-asks once. After an answer it must act within
  authority and record a continuation receipt tied to that exact answer
  and action evidence. Saved, delivered and acted on are separate states.
  In chat: "Check whether my answer was acted on and show the evidence."
- **Live refresh:** on ordinary turns, including "continue", the tedi
  refreshes referenced commitments from the message, memory and session.
  If a live read fails, it withholds task actions based on remembered state.
  In chat: "Refresh this Work's current state before continuing."

For external coding sessions, a directed inbox entry still needs a running
host hook or listener to reach execution. A queued wake is not proof of a
resumed turn.

### How Tedix tracks coding sessions

The [Scheduler](./how-work-is-organized.md#work-run-glossary) handles admission
and lifecycle. The local runner manages admission, heartbeats and settlement
for the sessions it starts. When using the CLI to manage your own session,
register its identity with `tedix agent start`, then run
`tedix session start "<title>" --project PROJECT_ID --work-item WORK_ID`
inside the executing session. Report liveness with `tedix session heartbeat`
and the outcome with `tedix session done "<note>"` or
`tedix session fail "<note>"`. Use the same CLI profile and organization
throughout.

The server records a stale event after N without a heartbeat and retires the
Attempt at 2N. N is half the server-issued lease (currently 2.5 minutes); the
two-minute server tick bounds detection latency. Heartbeats can recover a
stale session before expiry; expired Attempts need fresh admission. Killing the
local harness does not stop server detection. Attention shows a stale session as
blocked and keeps expired Work available in its existing project's backlog.

Coordinators read the server's `workItems.listAttemptProjection` projection,
including `laneState`, and canonical Work readiness, request ledger rows and
Interactions. They never use a local `night-log.md` as session state. A reported
success wakes the Work's owning, steward or project lead tedi to verify the exact settlement
against its claimed SHA, document or Work result and post a receipt. Configure
a tedi owner or steward on the Work, or a lead tedi on its project. The local
session reports success; the Work's owner or steward completes it after verification
(see [How work is organized](./how-work-is-organized.md#who-completes-a-work-item)). A wake
grants no approval and does not itself prove verification or delivery.

The request tracker's timer can complete verified runner-managed coding Work only
when the organization's active policy pack explicitly configures
`kernelRequestCoordinator.workAttemptDelivery.completion` with `projectIds`
and a `repositoryTargetId` from its `repositoryTargets`. Omission leaves Work
open at `ready_to_complete`; platform defaults grant no completion authority.
This opt-in is an operator approval decision, separate from installing code.
The timer supports low- and medium-risk coding Work whose latest Attempt
settled successfully. It rechecks fresh main delivery, the API build, and the
configured surface's exact SHA receipt from a successful managed Ship before
completing. Policy revocation, a changed request or a newer Attempt fences the
write. Missing delivery or Ship proof stays pending until the verification
window closes, then produces one repair Work. No model or open chat is needed.

To limit verification to a canary cohort, set
`kernelRequestCoordinator.workAttemptDelivery.workItemIds` to those Work IDs.
Omit it for all runner-managed Work; an empty list processes none. This filters
intake before its batch limit and pauses reconciliation of excluded Work.
Leave `completion` absent to keep timer completion authority disabled.

To dispatch a Codex or Claude session, Tedix opens a Work-linked `handoff`
Interaction for the executing user's canonical id, with
`metadata.laneRequest.harness` set to `codex` or `claude-code`. Bound
`tedix channel codex` and `tedix channel claude` sessions receive its
`lane.requested` event. Pending open requests replay when a channel binds.
The recipient reads the Interaction and server readiness, then obtains its
own Work admission before executing; concurrent recipients cannot share an
Attempt. Event content carries identifiers, never instructions or credentials.

### Local runner

To give Work to the tedi runner on a Mac, use
`tedix work create --executor local:tedi`. Use `--executor tedi` instead to
select the cloud tedi. The `local:` prefix distinguishes where the task runs;
the Mac's runner still starts with `tedix runner serve --executor tedi`.

`tedix runner serve --executor EXECUTOR --workspace CLI_PROFILE --organization ORG_SLUG`
runs on a person's machine and picks up Work assigned to that executor. For
the current executor names and options, run `tedix runner serve --help`. A tedi runner
(`--executor tedi --tedi <slug>`) has a tedi do the task in the run checkout
through the Mac's machine tools and needs the machine's write tools switched on.
Each machine tool call the Mac answers is recorded locally in
`~/.tedix/machine-tools/audit.jsonl`: the call id shown by `tedix machines calls`,
the tool, a hash of its input, how long it took and whether it worked.
The slug can be any active tedi of the organization, or the personal tedi of the
person whose Mac runs it.
It filters by
executor on the server before paging, so a large backlog for other executors
cannot hide its own Work. Each agent runs in its own session, with its
own Attempt and request budget.

A runner belongs to one workspace. For example, the same executor enrolled under two
workspaces of an organization runs as two runners, each with its own
folder, lock and run state under `~/.tedix/dispatchers/`.

To use the T3 executor for several projects in one organization, install one
host agent duty per project with `tedix runner serve --executor t3 --project <UUID>
--repo <checkout> --workspace <profile> --organization <org> --install`.
Each project has its own runner lock. When replacing an older runner
that used the organization-wide lock, let its in-flight Attempts
settle before stopping it and switching that project to the new duty.

A runner without `--project` leaves a project's Work alone when that project
has its own enabled runner with a different `--repo` on the same computer and
the Work names no repository. Work that names one in
`metadata.laneDispatch.repository` starts on any runner that has it. When
several runners on one computer could start the same Work, the first one
prepares it and the others leave it until it has an Attempt.

The Scheduler saves placement decisions on the server in each Attempt's
`metadata.routing`: the rule, executor, actual and configured models, skipped routes and
matching Clef choice. Clef choices are also saved as Work comments before a
handoff, including the chosen route and the reason. A null choice means there
is no recorded Clef decision for that Work revision.

In a routing policy, each `tools.<executor>.menu` entry can name a
`difficulty`: `mechanical`, `general` or `hard`. Large, high risk or complex
tasks use the hard tier; small or routine tasks use mechanical; other tasks
use general. An explicit Work model pin wins. If no menu entry names the
matching tier, the existing menu and configured route remain the fallback.
For prepaid capacity such as Vertex, a local `budgetFiles` entry can contain
`{"credits":{"balance":9000,"total":10000}}`. Use the same units for both
numbers and refresh the file within `signalMaxAgeMs`. A balance without a total
is shown but cannot establish a proportional share. A zero backup credit
balance does not exhaust an unused subscription allowance. Cost estimates
are spending history, not a credit balance.

Clef reserves individual menu choices marked `hard` for hard Work. For example,
marking Bedrock Opus `hard` keeps it out of general Work without excluding other
Bedrock models. With allowance pacing, a Claude subscription choice marked
`hard` also opens to general Work while the forecast leaves its allowance
unused. The reservation returns once the forecast is back on pace. Small and
routine tasks never use it. Without allowance pacing, Clef can sample a route from recorded
route or model-family results and choose a route with a lower
expected cost per landed Work whose estimated success is within five
percentage points of that pick. Cost per landed Work is the average cost per
run, failed runs included, divided by the estimated success, so a cheap route
that often needs a retry can cost more. A subscription route is valued at its
share of the plan's allowance, shown as "plan share", and metered routes at
their recorded spend. The routing reason lists the cost per landed Work for
each scored route, or why it is unknown. With no
such results, Clef weighs the estimated price per run when judging which
route fits. Tedix uses that judgment at 30% probability or higher, with the
routing profile's default available as a fallback. Checks use results from
other checks. In Tedix OS, **Settings → Routing** lets owners set the default
and switch routes off. Routing history shows the reason alongside the chosen route.

Organizations without a saved policy inherit the platform's list of
subscription and hosted routes. Runners still need local enrollment,
provider access and the capabilities the task requires. A saved policy
keeps its own route list. Upgrade the API before updating runners.

Local runners ask Clef with allowance pacing. The runner forecasts each
Claude and ChatGPT window to its reset from the plan's own readings, which
include interactive use as well as runner Attempts. It spreads the allowance
left above the reserve over the days left, so a quiet day leaves a larger
share for the next one. Set `paceReservePercent` to keep a share
available for interactive use. With a zero reserve, automatic ChatGPT picks
still follow the weekly pace line. For other providers, zero switches
off weekly pacing and keeps the near-limit check. Use `paceReservePercentByOwner` to raise that
share for Work assigned to a particular person as accountable owner.
In the last `paceTaperHours` (30 by default) the reserve tapers to the
near-limit floor, so little is lost at the reset. Set `paceTaperHours` to 0 to
keep the full reserve. A window takes new runs while its use is under the pace
line: the elapsed share of the week's usable allowance plus `paceLeadPercent`.
A short burst never closes a plan under its line. A model's own window, such as `Weekly · Fable`, limits
only that model, and the plan's shared window still applies. Among routes
within five percentage points of the best expected success, Clef uses the
first provider credit pool that covers the run if the runner lists it before
the first subscription with spare allowance. Otherwise, when several plans are
under their pace line, Clef shares picks by how much allowance each plan has
per hour until reset. It counts picks from the past day and any older runs
still open. Within the selected plan, it picks in this order:

1. Subscription allowance that would otherwise expire unused at reset. Early
   in the week, a Claude route also counts here, ahead of credit pools, when
   every window that limits it is forecast to reset with at least 10 points
   left above the reserve, and only while the model is within the profile's
   route share limit. Its expected success must be within the usual five
   points of the best. On the first Attempt of Work other than Checks, a route
   with fewer than 20 results of its own may sit up to 15 points below, on
   every general task and on about half of hard tasks. ChatGPT does not count
   here early in the week.
2. Subscription allowance under its weekly pace line. A route with its
   own spare window, such as Fable, comes first for hard Work and last for
   other Work, unless that window would otherwise expire. Then the route with
   more room left today wins.
3. Azure or Bedrock credits whose reported balance covers the run's expected
   cost: an available provider credit pool, or `startupCredits` after
   today's spend. When loading a shared `t3/opencode` balance, runners move
   it to the sole configured provider if unambiguous. Otherwise they keep
   it unassigned under `t3/opencode/*`. This entry holds providers without
   an explicit balance, including newly discovered ones. To resolve it, save
   the actual balances under `t3/opencode/azure` or `t3/opencode/amazon-bedrock`
   and remove the shared entry. Never copy one balance to both providers.
   Clef prefers pools projected to last until expiry over pools projected
   to run out early. Among these, the lowest
   expected cost per landed Work includes retries. Routes within 20% of the
   lowest cost compete on estimated time per landing using measured run time
   and runner load.
4. A subscription route that is ahead of pace, except ChatGPT. Automatic
   allowance pacing holds Codex subscription routes until a fresh reading
   shows room. If no eligible route remains, the task waits.
5. A metered route without a reported credit balance that covers the run.
6. A non-ChatGPT subscription route that is exhausted or lacks a fresh
   reading. None of these count as spare allowance.

When two routes sign in to the same account on a machine, name the account
in `sharedAccountSlots` and list both routes. For example, a `bedrock` entry
with `routes` set to `["opencode/amazon-bedrock", "t3/opencode/amazon-bedrock"]`
and `maxRunning` set to `1` lets only one of them run at a time per organization
on that machine. Use the same entry on runners that share the account.

For general Work, this means Clef uses paced subscriptions first, then verified
credits on eligible routes. If neither is available, it can still use spendable
subscription allowance ahead of pace before falling back to a comparable metered
route. For example, an eligible Azure Sol route can win with the reason
“no comparable route has spendable subscription allowance or verified credits
for this run.” Azure is an example of a metered fallback; the policy does not
give a provider priority just because it is listed first.

An escalation step applies the same order among the routes eligible at that
step. Configured route order and share limits do not decide these picks.
Model exclusions, hard-tier reservations, backoffs and near-limit floors
still apply. The receipt names the state of each route's allowance and its
measured run time. Dispatcher health reports each plan window's forecast:
allowance left at reset, days it runs short and the reading's age. It also
counts metered picks made while a subscription window still had allowance
within its pace, apart from picks where only routes below the success margin
had that allowance.

Before it judges, Clef reads three task features from the Work's title,
description, kind and tags: difficulty (`mechanical`, `general` or `hard`),
area (one of the Tedix areas, or `other`) and size (`small`, `medium` or
`large`). Clef answers only from these closed sets and never picks a route in
that read. A feature Clef is less than 50% sure of is left unknown. The routing
decision records the features it read. Routes are then scored on recorded
results for Attempts routed with the same features, when at least five such
results exist. Otherwise, or when Clef could not read the features (timeout,
error or malformed answer), routing continues and scores on every result for
this kind of Work, as it did before. The routing decision records which basis was
used: `features`, `all-outcomes` or `no-features`.

Admission and settlement are Work events; tool calls and run failures are
Attempt steps. Read them through `workItems/listAttempts`, `workItems/listEvents`
and `workItems/listAttemptSteps`, respectively.
These Work records are retained for at least 30 days;
rotating the local runner log does not delete them. Runs made before the
runner update may have no routing receipt.

For local diagnostics, check `event` in `dispatcher.log`; the runner also
writes these names to standard error. Log files from older CLI versions use the
previous names.

| Event                        | Previous name              |
| ---------------------------- | -------------------------- |
| `scheduler-admission-held`   | `machine-admission-held`   |
| `placement-cache-loaded`     | `routing-cache-loaded`     |
| `placement-config-invalid`   | `routing-config-invalid`   |
| `placement-config-override`  | `routing-config-override`  |
| `placement-config-reloaded`  | `routing-config-reloaded`  |
| `placement-hold-note-failed` | `routing-hold-note-failed` |
| `placement-hold-save-failed` | `routing-hold-save-failed` |
| `placement-escalated`        | `routing-escalated`        |
| `placement-failover`         | `routing-failover`         |
| `session-result-warning`     | `lane-result-warning`      |

Lease, throughput and recovery events such as `admitted`, `settled` and
`skipped` keep their names. The Work event ledger is unchanged.

Every ten seconds a runner writes an `event-loop` entry, so a quiet log means
an idle runner, not a stuck one. `maxDelayMs` is the longest time the runner
stood still in that period. `cpuMs` is the CPU time it used while it stood
still and `pageReads` the memory pages it read from disk. A long delay with
little CPU time means the computer was too busy to run it. `openRuns` counts
the tasks it was running.

When a T3 run starts, a `session-prepared` entry says how long its session took
to register and how much longer the dependency install ran. The runner asks
for an Attempt only after both are done.

On a Mac, `tedix supervise` starts each runner at normal priority, and the
runner starts its agents, checks and installs at a lower one.

If Tedix refuses to admit a Work Item, the runner waits longer before each new
try: 10 minutes, then 20, then 40, then an hour at most. If preparing the run
fails the same way again, the wait starts at one minute and doubles up to an
hour. Repeated failures alone do not hold the Work or post a comment. Fix the
cause and a later try can start it.

When a coding session finishes, the runner records the commits that already
landed on `origin/main` with its settlement. A commit that landed before the
session started counts too, as long as an admitted Attempt on the same Work
covered the time it was made, for example a person's own session that pushed
the fix and left the item open. When the runner will not count a commit a
session cited, it writes a `custody-rejected` line with the reason to
`dispatcher.log` in that runner's folder under `~/.tedix/dispatchers/`.
Read that line before retrying a session that settled with "No landed commit".

A change delivered as a new skill revision has no commit either, and needs no
`artifactKind`. Activate the revision, complete a run on it, then submit
evidence for the held Attempt with
`--claim-key delivery --evidence-kind skill_revision` and
`--evidence tedix://skills/<skillId>/revisions/<revision>/runs/<runId>`. When
the Attempt settles as succeeded, the server checks that this revision is the
live one and that the run completed on it after the Work was filed. The skill
may belong to a tedi. It may also belong to another organization, such as a
customer's, when the person accountable for the Work is an active owner or admin
there. Otherwise the settlement is refused with the reason, and a runner records
the Attempt as failed.

To fix the revision in advance, accept Work with `metadata.artifactKind` set to
`skill_revision`, `metadata.artifactSkillId` set to the skill UUID and
`metadata.artifactSkillRevision` set to the revision. Only that revision then
counts, and the run may be older than the Work. For an active skill of the
Work's own organization that belongs to no tedi, the evidence can also be
`skill://runs/<runId>`.

For an installed runtime app, accept Work with `metadata.artifactKind` set to
`runtime_app_revision` and `metadata.artifactRuntimeApp` set to an object with
`workspaceId`, `gadgetId`, `revision` (a positive integer), and `revisionId`.
The three IDs are UUIDs. Submit evidence for the held Attempt with
`--claim-key delivery --evidence-kind runtime_app_revision` and
`--evidence tedix://workspaces/<workspaceId>/gadgets/<gadgetId>/revisions/<revisionId>`.
The runner discovers authorized app read tools in its selected organization,
checks that the app is active in the configured workspace at that exact current
revision, and confirms that revision has runtime code. It retains the evidence
reference and revision metadata, without copying tenant source into the repo.
A past revision that is no longer installed does not qualify. Unavailable reads
retain settlement for retry; missing evidence or a mismatched revision fails
proof. Recover previous app Work only through its owning runner and Attempt;
this contract does not authorize another session to settle it.

Native sheets also have a commit-free API closeout path. Accept Work with
`metadata.artifactKind` set to `native_sheet_revision` and
`metadata.artifactNativeSheet` set to `workspaceId`, `outputId`, `revisionId`
(UUIDs) and `revision` (a positive integer). Submit `native_sheet_revision`
evidence on the admitted Attempt with the URI
`tedix://workspaces/<workspaceId>/outputs/<outputId>/revisions/<revisionId>`.
The server reads the current active sheet and its saved content at that exact
revision. A missing, archived, superseded or invalid sheet cannot close Work.

A CMS theme change lands in the site's theme repository, so it has no product
commit. It needs no `artifactKind`. After `commit_theme_artifact_files` and the
theme release, check that `theme_list_versions` shows the change in the active
version. Then submit evidence for the held Attempt with
`--claim-key delivery --evidence-kind cms_theme_commit` and
`--evidence tedix://cms/theme-commits/<commit>/receipts/<jobId>`, using
`result.commit` and `jobId` from the commit receipt. When the Attempt settles as
succeeded, the server reads that receipt and the active theme version from the
organization's own CMS sites. The commit must be newer than the Work, and the
active version must be built from it or from a later commit that contains it.
Otherwise the settlement is refused with the reason, and a runner records the
Attempt as failed.

For a direct native sheet or runtime app Attempt, use `settle_work_attempt`
with `outcome: "succeeded"`, `complete.expectedWorkItemVersion` and a typed
`settlement`: `mode`, `evidenceId`, `evidenceUri`, and the configured artifact
fields above. This settles the caller's latest admitted Attempt and completes
Work atomically without a Git commit or a change of Work kind. Runner-owned
Attempts stay with their runner and still require its exact outcome
declaration. Actor, organization, admission, Work revision and human-reserved
action checks still apply. Historical comments alone do not qualify as proof,
and a cancelled Work Item stays cancelled.

Some Work is finished on a local branch that must not be pushed yet, for
example one step of a stack that lands later. Accept that Work with
`metadata.artifactKind` set to `local_branch` and `metadata.artifactLocalBranch`
set to an object with `branch` (the branch name) and `baseCommit` (the full SHA
the branch starts from). The session commits on that branch in its checkout, leaves
the checkout clean with the branch checked out, submits its test results with
`--claim-key delivery --evidence-kind test_report`, and declares the branch tip
as `commitSha` in its result. The runner checks that the branch is at that
exact commit, that it descends from `baseCommit`, that every new commit names
this Work and a session whose admitted Attempt covered the commit time, that
nothing is uncommitted, and that the test evidence belongs to the held Attempt.
It records the branch, commits and evidence reference with the settlement and
pushes nothing. The checkout stays on disk because it holds the only copy.
Without this setting an unpushed commit never counts: a session whose Work can
only be delivered locally should declare `deferred` rather than `completed`, so
the Work stays open without a failed Attempt.

Coding Work without delivery proof settles as failed, even when the
harness exited normally. After success the runner requests Work completion
under its original session, retaining any denied or interrupted request for
bounded retry. Work that needs an authority listed in `checks.ownerOnly` of the
organization runner policy stays with its owner to complete. A session's report and
Work completion do not independently verify the result.

If dispatchable Work waits while no runner has admitted an Attempt for a
while (45 minutes by default), the organization owner gets one attention item.
Only organizations whose active policy pack enables the request tracker
(`kernelRequestCoordinator.enabled`) get this item.
It is not repeated while the condition lasts and is withdrawn once a runner
picks Work up again. An organization setting changes the wait or turns the
alarm off.

### Engineering shift

Tedix itself can drive the coding queue. An organization records a
tedi-owned scheduled automation (the Tedix organization's is the CTO's
`engineering-shift`, every ten minutes) whose `schedule.params` hold the Work
project, the target number of queued items per executor, the red threshold in
minutes, the CI and Ship workflows to read through the GitHub app, and the
Output for the morning summary. Each run keeps accepted coding Work assigned per
executor round-robin, files one scout item per short executor when the
unassigned pool is empty, files one high-priority fix item when the latest
finished CI or Ship run failed and the failing streak is older than the
threshold, and in the 06:30 Berlin slot inserts a dated section into the
summary document: Work completed in the last 24 hours, CI and Ship counts and
red minutes, the queue per executor and what runs next. Counts, cadence and
executors change through `improve_skills` on that skill, never through code.

Install one runner per executor and project. The Tedix host agent keeps each
runner running:

```sh
tedix runner serve --executor EXECUTOR --project PROJECT_ID \
  --workspace CLI_PROFILE --organization ORG_SLUG \
  --coordinated --accept-proposed --install
```

A tedi's manifest cannot accept Work,
so a fix or scout item the shift files stays proposed until the runner for
its executor accepts it from the item's `## Done when` section
(`--accept-proposed`). A local chat or script is no longer part of the loop;
when it stops, the schedule and the runners keep running.

## Request an agent or connection

When your installation supports agent requests, open **Organization** in
Tedix OS and go to **Agent request approvals**. The organization owner can
turn **Allow agent request approvals** on or off. With it on, an agent can
submit a request for an independent owner or admin to approve. Only the
owner can change the switch directly in Tedix OS.

Use the existing Work approval tools. Discover the proposal tool and its
current schema before calling it. Bind the request to an open Work Item and
its exact version, and name an independent organization owner or admin as
the user approver. The requester and approver cannot represent the same person.

| Action           | Proposal kind      | What approval carries out                                                                                              |
| ---------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `agent.create`   | `tedi`             | Creates a standard tedi using the installation's current defaults and limits.                                          |
| `agent.create`   | `external_agent`   | Registers an external agent against an existing machine identity (an M2M client or a CI key). It issues no credential. |
| `agent.connect`  | `connection`       | Creates a named organization account slot for an installed OAuth provider that supports multiple accounts.             |
| `resource.grant` | `connection_grant` | Applies the exact consumer policy to an existing organization account slot.                                            |

Each proposal carries `ownerUserId`, `justification` and `dataSensitivity`
(`public`, `internal`, `confidential` or `restricted`), plus an optional
`ownerTeam` label. The owner must be an active organization member. Provider
templates supply a default sensitivity of `confidential`; put the chosen
sensitivity explicitly in the proposal so the approver sees it.

For example, the proposal body for a tedi is:

```json
{
	"kind": "tedi",
	"name": "Research",
	"slug": "research",
	"ownerUserId": "<canonical-user-id>",
	"ownerTeam": "Research",
	"justification": "Prepare research for the team to review",
	"dataSensitivity": "internal"
}
```

Requests use the existing approval inbox and Deck. Approval and execution
have separate receipts: read `proposal.execution` to distinguish pending,
running, succeeded and failed execution. A failed execution needs an operator
to inspect the target before requesting another action. An interrupted running
execution also needs inspection; it is not automatically replayed.

A connection slot starts with no agent consumers and no provider grant. The
person still completes provider consent and redeems their own connect ticket.
Approve a separate `resource.grant` proposal when agents should use that account.

Connection owners can also limit which tedis or exact skill revisions may use
their personal credentials. Discover `connections.setConsumerGrants` and
`connections.getConsumerGrants`: `scope: "user"` reads or changes the signed-in
person's policy in the current organization; omitted scope means organization
credentials. Only the person can change their personal policy. A provider's
policy and a named account's policy must both allow the consumer. These limits
apply before credential lookup, including labeled providers and personal
fallbacks. The person's own direct use remains available. That includes a change
they ask Home for themselves, once it is approved. A change that a tedi, a skill
or a connected agent asks for still needs the grant.

When a tedi is refused, Tedix puts an access request in the connection owner's
existing inbox. Retries reuse one card for the same tedi, exact skill revision
and connection. Accepting the card adds that consumer while keeping the other
grants; declining leaves access blocked. A skill request allows only its exact
revision. The owner and consumer are checked again when the person accepts.
This approval changes Tedix access rules; provider sign-in and consent remain
with the person.
Creating an agent does not grant an Earned Delegation entrustment or recertify
one. Direct `tedis.create` remains available under its existing authorization.

## Let an agent manage Work

An organization owner or admin can let a named external agent edit, cancel or
assign Work. Open **Settings → Connected agents**, open the agent's row menu,
choose **Work permissions…**, choose all Work in the organization or one project, pick
the actions (**Edit and re-file**, **Cancel**, **Choose who does the task**) and save.
**Revoke grant** removes it. Through MCP, discover
`set_external_agent_work_management`; pass `grant: null` to revoke.

A grant for the whole organization also lets the agent move Work to another
project. A project grant covers only Work in that project. The agent must be
active, and Work whose latest Attempt is queued, running, waiting or retrying
cannot be changed this way. The grant does not cover payments, sign-ins,
outgoing messages or deletes; those keep their existing permissions.

## Publish a discovery document

An organization can publish a Personal Agent Protocol discovery document so a
person's own agent can find the organization's MCP address. An owner or admin
adds `metadata.personalAgentProtocol` through `organizations.update`; other
settings stay as they are:

```json
{
	"domain": "team.example.com",
	"mcpUrl": "https://mcp.example.com/mcp",
	"description": "Shared project information, tasks, and results"
}
```

Tedix then serves the document at
`https://<organization-host>/.well-known/poppy.json`. `domain` must be the
hostname that serves it. The document lists the organization's name and that
one MCP address, and marks protocol sign-in as disabled. A missing or invalid
setting, a different hostname, or an organization being offboarded returns 404.
The document also says when your organization asks for approval before an action,
or adds notices and pages to its answers. See
[Ask for approval before an action](mcp-app-platform.md#ask-for-approval-before-an-action).

The agent side of the protocol lives in `tedix poppy`. `tedix poppy keygen`
writes a private ES256 JWK outside the repository and prints the client
metadata document and JWKS to host at the `client_id` URL and its `jwks_uri`
on the same host. `tedix poppy discover --company <host>` reads a company's
`/.well-known/poppy.json`, and `tedix poppy call --company <host> --identity
<id>` sends one request with `Poppy-Version: 1.0` and a signed
`Poppy-Session` JWT bound to the method, URL, audience, session, user and
agent. `--unsigned` sends the same request without Poppy headers so the
company answers it as unidentified. `tedix poppy identities` lists the
simulated personas for demos; each name starts with "Simulated". The key is
read from `--key-file`, `TEDIX_POPPY_AGENT_KEY_FILE`, or the
`TEDIX_POPPY_AGENT_JWK` secret and is never printed or committed.

## Limit a GitHub connection

An administrator can open **Accounts → Organization**, expand a GitHub account's
**Details**, and enable **Only these repositories**. Enter one `owner/repository`
per line, then save. An empty list blocks every repository. Limits on the default
connection also apply to its named organization accounts; an account's own limit
can narrow that list further. Consumer grants still decide which tedis and skill
revisions may use the connection.

Limited GitHub connections support issue updates (`issue_write` with
`method: "update"`), file reads (`get_file_contents`), and file updates
(`create_or_update_file`) through GitHub's official MCP endpoint. Other operations
and transports are refused when limits are set. Personal connections keep their
own access rules.

A pending approval does not preserve access. Execution checks the current limits
again, including a provider's approval continuation. Removing a repository while
its update awaits approval prevents that replay from making the update. Agents
must report a refusal and request the required access rather than switch accounts.

## Authority and evidence rules

- Read-only discovery does not authorize a mutation.
- Treat write-capable calls as production changes to the selected organization.
- Human-required consent, MFA and user presence belong to the human. Other
  approvals go to the designated independent principal, which may be a tedi.
  The one exception is Tedix's own permission page for a test account, within the
  [limits for test sign-ins](#limits-for-test-sign-ins).
- A queued automation run, green test, commit, or health check proves only itself.
- For completion, read the settled run or task, relevant artifacts, mutation
  receipt, and live target state.
- Preserve `supportedClaims`, `unsupportedClaims`, and evidence references from
  tool results. Do not upgrade partial evidence into a stronger claim.
- Never request, print, or persist browser cookies, OAuth grants, API keys, or
  secret-provider values.
- To check a deploy, read the service's `/health` endpoint and compare its
  deployed SHA with the commit you expect. To check that Chat answers, use
  the verified-session test chat tools in
  [Check Chat and Work](#check-chat-and-work-in-headless-playwright). Never
  send a Home turn (`ask`, `tedix ask`) as a probe: Home can turn a message
  such as "reply with PONG" into a question in a person's Needs you list.

A question to a person lands in their Needs you list, so send one only for a
decision or step that person alone can take, and give a one-line `reason`.
Never send housekeeping, such as closing or cancelling scratch Work or
confirming a cleanup: finish it yourself, or record it on your own Work Item.

## Record your autonomous decisions

When you decide something on your own that a person might later ask about,
such as pausing a session, choosing between fixes, raising a limit or picking an
architecture, record it with `record_agent_decision` or `tedix decide`:

```sh
tedix decide '{"agentName":"Lead","decisionClass":"lane.pause","question":"Pause the idle review session?","options":[{"id":"pause","label":"Pause it"},{"id":"keep","label":"Keep it running"}],"chosen":"pause","reason":"Idle for an hour while holding two slots.","reversibility":"two_way","confidence":0.8,"workItemId":"<uuid>"}'
```

The `agentSession` defaults to your session. Give the options you weighed, the
one you chose and why, how easy it is to undo, any protected effects (data,
contract, production, money, consent, message, commitment) and your confidence.
Link the Work Item, commits, an Output, or an earlier decision with
`priorDecisionId` and `priorRelation` (`depends_on` or `supersedes`).

- The person you work for sees it in their Activity as "Decided by <agent>". Routine
  decisions are grouped into one digest per day.
- Once a day, after the organization's review hour, a Decisions card lists the
  decisions a person may want to check: those that touch protected effects,
  are hard to undo, or that you were unsure about.
- When you learn how a decision turned out, record it:
  `tedix decide outcome <decision-id> worked|reverted|partial '<evidence>'`.
  Add `person` when a person overrode or undid it; that is recorded as a
  correction and teaches agents which kinds of decision to leave to people.
- `tedix decide list` shows recent decisions, their outcomes and which
  decision classes have earned trust.

Recording a decision never grants authority. A decision that needs a person
still goes through an approval first. Record the decisions that matter, not
every step: each session may record a limited number per hour.

## Repository agents

The public [tedix-hq/tedix](https://github.com/tedix-hq/tedix) repository has a
root `AGENTS.md` with scoped repository rules, validation commands, and
architecture invariants. Read it and the nearest scoped `AGENTS.md` before
changing files. The [coding-agent operating manual](./AGENTS.md) is the same
guide on this site.

For a human first run, continue with [Getting started](./getting-started.md).

## Situational recall for local sessions

Approved memory lessons can carry `learningFeed.triggers`: `pathGlobs`,
`commands`, `keywords`, and optional `repos` and `organizations` constraints.
Use `update_lesson_triggers` to edit them, or `backfill_lesson_triggers` to
infer missing triggers in bounded batches with a small model. Existing triggers
are preserved. An edit to your own personal rule applies at once. An edit to a
team rule waits: the reply says `waitingForApproval`, and the current triggers
stay in use until an owner or admin approves the new ones in Tedix OS. These are memory records, not repository rules or CI gates.

In Tedix OS, **Brain > Rules** lists every rule, with those waiting for
approval first, and filters them by team or personal and by status. A team rule
in use shows who approved it and when, or says that this was not recorded.

A session shows a lesson at two moments, and each lesson once per session until
its context is cleared or compacted:

- **Before an action.** The local plugin's `PreToolUse` hook calls
  `tedix hooks situational-recall` for file edits and shell commands. A lesson
  fits when the edited file matches one of its `pathGlobs` or the command
  matches one of its `commands`. Reading or searching a file is not an edit, and
  `keywords` do not count here.
- **When a message arrives.** At most three lessons are added, and none when
  nothing fits. A lesson fits when it shares at least two telling phrases with
  the message that few other lessons contain. Triggers do not count here. In a
  runner's brief only the task is read, not the runner's own rules. A lesson the
  message already contains is not added again.

Matching happens locally against a catalog cached for up to five minutes per
credential, organization, repository and harness. It uploads no target paths,
commands or message text. Lessons arrive with a soft reminder to apply them; a
failed recall never prevents the action.

Launchers should obtain their prompt with `tedix session brief <brief-file>
--host codex` (or `claude`) and pass its output to the harness. `session start`
also prints the recalled context and enriched brief in its JSON receipt;
`--brief-file` supplies the full brief instead of just the title. `work handoff`
prefixes the launch prompt automatically. This path works independently of
plugin hook trust. A missing catalog is reported as unavailable in the session
receipt, and grants no execution authority.

The server also adds matching lessons to a session request based on
its prompt. The repository comes from `metadata.laneRequest.repo` or an explicit
`Repo <URL-or-path>` line in the brief;
`laneRequest.harness` selects the host. The recipient preserves that context
when launching the session. Dispatch to another user never includes the sender's
private lessons. `metadata.lessonRecall` records which lessons were prefixed;
that is an offered brief, not proof the receiving model read it.

`session fail` reports the failure reason to `record_lesson_incident`. Incident
fingerprints link recurring failures to lessons that already existed; the record
keeps the reported session, harness, hook trust, dispatch path and delivery state.
A suspected delivery gap creates proposed Work, once per fingerprint, lesson and
actor session. Unknown delivery stays unknown; an observed delivery does not
create a delivery-gap proposal. Other incident producers can use the same tool.

## Worker logs

For authorized production diagnosis, runners and coding agents use the source
checkout's log command with the existing local `cf` login and account selection:

```sh
bun run logs -- --service tedix-api --needle os_output_sheet_range_saved --since 20m
bun run logs -- --service tedix-api --gateway --since 20m
bun run logs -- --trace <cloudflare-trace-id> --since <ISO-start> --until <ISO-end>
```

An agent without that checkout, such as a tedi, uses two read-only gateway
tools instead. `analytics.query_production_logs` returns the same short rows for
a `service`, literal `text` or `traceId`, over `sinceMinutes` (20 by default).
`analytics.list_production_workers` names the Workers that run. Both need
`mcp:observe.read` and work only for the installation's operator organization.
The Cloudflare tokens stay on the API Worker, and neither tool can change,
deploy or delete anything.

The command wraps `cf o11y telemetry query`, uses the
`cloudflare-workers` dataset, and prints one compact JSON row per event. It
does not log in, store credentials, or change the account. A missing login or
provider permission still needs the normal owner access path.

`--since` accepts a duration (`s`, `m`, `h`, `d`) or ISO timestamp; `--until`
defaults to now. `--limit` defaults to 100 (maximum 1000); a full page warns
that results may be incomplete. Narrow the window before claiming absence.
`--service` accepts the short names `tedi-runtime`, `workspace-do`,
`gateway-auth`, `api`, `mcp`, and `os` and queries their deployed names
(`tedix-tedi-runtime`, `tedix-workspace-do`, `tedix-gateway-auth`, `tedix-api`,
`tedix-mcp`, `tedix-os`); other names pass through unchanged. The gateway's
grant and session checks run in `gateway-auth`. The first line on stderr names the service queried.
Omit `--service` to include other Workers in a trace. `--trace` matches
Cloudflare `$metadata.traceId`, which differs from application trace IDs.

`--gateway` finds `mcp_grant_timing`, `resolveSessionAuth`,
`recordVerifiedMcpExecution`, `recordPolicyToolApproval`, `/audit/createEvent`,
and `/audit/createTelemetryBatch`.
Grant rows carry `total_ms` and stage laps. For a Connect consent lookup check,
use an existing authorized multi-organization grant and send a read-only request
with the gateway alias selected explicitly. Find its `mcp_grant_timing` row by
Cloudflare trace and request. A successful single-organization lookup has
`outcome: "allowed"`, `organizations` greater than one, `explicit_target: true`,
`snapshot_reads: 1`, `memberships_loaded: 1`, and `broad_fallback: false`.
`snapshot_reads` counts attempted consent snapshots and `memberships_loaded`
counts rows returned across them, including any fallback.
RPC completion messages carry elapsed milliseconds; invocation rows carry
`wallTimeMs` and `cpuTimeMs` when available.
Save rows carry `handlerMs`, `commitMs`, and lookup laps. Correlate by trace,
request and timestamp; several tool calls can share a trace. Gateway auth and
audit calls surround the handler, and detached work may overlap, so do not add
all rows into a serial total. For request-local gateway versus handler phases,
also inspect the tool result's `com.tedix/timings` metadata: `auth`, `policy`,
`catalogResolution`, `handler`, `persistence`, and `total` in milliseconds.
Keep private log content in the matching Work evidence, outside public source.

## Devin sessions

[Set up Devin](./cli.md#devin-cli-desktop-and-cloud) before assigning it local coding Work.
Choose executor `devin` in Work or run
`tedix runner serve --executor devin --workspace <profile> --organization <org>`.
`any-local` considers Devin only when `devin auth status` confirms it is usable.
The runner obtains a persistent native session and resolved model through
ACP metadata before starting an Attempt; missing metadata stops before a model
turn. Its normal admission, heartbeat, lease expiry and settlement rules apply.
Devin receives the same accepted outcome, brief and revisioned standing rules
as the other local executors. Native identity is `devin:<session-id>`; word-pair
ids are accepted alongside UUIDs. Never invent a session or reuse another host's
identity. Include the repository's Work and Agent-Session commit trailers and
`Co-Authored-By: Devin <noreply@devin.ai>` when Devin authors a commit.

The runner changes into the worktree and uses `-p --prompt-file`, native resume,
`--respect-workspace-trust false`, mandatory `--sandbox`, a generated `--config`,
and `--export`. It retains the ATIF transcript in the
private session temporary directory (or `--transcript <path>`), captures stdout as
the final message, and checks both the exported session identity and
`devin list --format json` before settlement.
Usage and cost remain unknown unless observed; stdout is a report, not verified
completion evidence.

The permission profile approves worktree file reads/writes, explicit development
command prefixes (`bun run`, `bun test`, `tedix`, `rg`, `ls`, `cat`, `sed`), selected
Git commands, `gh run list/view` and the documentation domains.
Sandboxing selects Devin's autonomous mode; the session PreToolUse hook still rejects
commands outside the explicit scope, including compound shell commands. Raw Git pushes, Tedix login, Wrangler deploy,
`curl`, `wget`, `ssh`, `scp` and `env` are denied. Use guarded `bun run push`.
Read/write denies protect credential stores, SSH keys, user configuration and
dotenv files. The OS sandbox applies the read denies to exec processes too;
indirect runtime reads cannot bypass them. This also prevents commands needing
those credentials from reading them. Shared Tedix plugin MCP access is disabled
before discovery, so it cannot refresh the owner's OAuth grant.
Each admitted Devin session gets its own Tedix credential instead. The runner
writes a store for that session only (`TEDIX_LANE_AGENT_STORE`) holding its one
Agent-Session and a short-lived session credential, without the enrollment key.
It renews the credential before each turn and every minute. Inside the session the
Tedix CLI reads only that store, so Devin can re-read its Work with
`tedix work context <id>`. The session cannot obtain a credential itself; an
expired one is reported as expired, and a blocked read of the host store is
reported as access denied.
For admitted Work, the runner supplies a current Work and Attempt snapshot
through the prompt file. It includes the accepted outcome and an exact binding
to the organization, Work revision, Attempt, executor and native session.
It includes no credentials, other Work or organization-wide context.
Devin ends its first turn with a `TEDIX_WORK_RESULT` JSON line containing that
`binding`, `outcome` (`succeeded` or `failed`) and `note`. The host checks current
admission, posts the note once using the session's identity, then reads back that
exact comment. It resumes the same sandboxed session for one verification turn.
Devin compares the saved body and returns `TEDIX_WORK_VERIFIED` with the binding,
comment ID and SHA-256 supplied in the readback. The host checks these values,
the saved note and current admission again. Other Work, organizations, Attempts
and sessions are denied; no arbitrary host tool or credential proxy is exposed.
Missing or malformed envelopes, stale admission, changed readback, incomplete
outcomes and delivery errors fail the run. An uncertain write is not replayed
within the exchange. A saved and read-back note records the agent's report;
it does not prove that report correct.
The session also fails if the sandbox or permission hook fails.
The runner supplies a temporary Git config containing only author name and email;
credential helpers and owner config remain hidden.
The user-level setup installs lifecycle hooks without the session permission hook.

Before ACP creation and every resumed launch, `.devin/` and `.claude/` must
match HEAD with no untracked or ignored additions. Executable project hooks are
rejected even when committed; use the hooks the runner generates. Verification disables
Git fsmonitor and text conversion helpers. Inspect and remove unexpected changes
before retrying.
Conversation exports matching `*.devin.atif.json` are ignored by Git.

Devin's live hook dispatch, ACP persistence and MCP read must be checked after
login with the smoke test. Unlike Codex, Tedix does not queue or automatically
resume idle interactive Devin sessions to deliver host agent replies; inspect
Tedix OS and continue the session yourself. ATIF token/tool import and historic
decision import are not implemented; session liveness and final stdout are reported.
