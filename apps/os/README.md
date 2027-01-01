# @tedix/os

The Tedix OS web application: where people see and steer the work their team
and its AI assistants share.

In plain words, it opens on **Home**, which shows what needs you, what is
running and your recent work. **Work** holds the decisions waiting for you, one
card at a time, and the updates on what happened. Around them sit Workspaces
for shared documents, sheets and presentations, and settings for who may do
what. It works on a phone and on a desktop.

To run it with sample data and no account, use `bun run --cwd apps/os dev`
(UI only) or `bun run-local --demo` from the repository root (full local
stack). [Development](#development) has the details.

## Overview

Tedix OS is the main working interface for durable company work. The entry
route opens Home. Work has the tabs Insights, Overview, Updates, Needs you,
Accepted, Planned (all work, projects, goals and work groups) and Done. Chat,
Workspaces, Files, Team, Skills, Brain, Apps and Connections share the
authenticated shell. Templates and Activity log are available
through Settings, alongside organization and personal settings:
personal appearance is browser-local, while durable tenant configuration uses
the canonical control plane. `Cmd/Ctrl+K` searches routes and projected resources.
This application renders and operates canonical Tedix API and MCP state. It
does not own a second planner, agent runtime, workflow engine, connector
system, or artifact store.

Workspace documents, sheets and slides open in reusable blueprint gadgets.
Their sandboxed clients provide rich text, a workbook grid and a draggable
slide canvas, and save through the shared Output revision boundary. Rich
exports use the saved revision, while semantic projections remain available
to CLI/MCP tools. There is no separate built-in editor: links to an output
open its gadget, and an output without one opens read-only until its editor
is attached.

The application is in production as the single multi-tenant `tedix-os` Worker,
serving every provisioned tenant at `{slug}.os.tedix.dev` plus the central
launcher `os.tedix.dev`.

The two origin classes are intentionally different. `os.tedix.dev` owns sign-in,
the active/provisioned organization picker, and `/cli/login`; it refuses tenant
API routes and never renders the operational shell. `{slug}.os.tedix.dev` owns
the full OS and binds every API request to that hostname's organization. An
unauthenticated tenant deep link returns through the apex, then resumes only
after the launcher proves the signed-in user may open that provisioned tenant.
The handoff is broker-owned: each OS origin navigates through a same-origin
`/auth/session-broker/start`, the Browser Session Authority serializes Descope
resume or tenant selection, and the Worker stores the result in the origin's
`__Host-tedix-os-session` HttpOnly cookie. Browser code never reads the session
JWT. Descope mounts locally where a journey needs it (login, consent,
invitation, step-up, end-user widgets), never app-wide, and always through the
one canonical non-persisting provider
(`src/shared/descope-provider.tsx`, `persistTokens={false}` +
`autoRefresh={false}`). The Worker
translates the product session to Descope's canonical `DS` name only while
forwarding to trusted API, MCP, and collaboration bindings. The CLI picker has
its own `__Host-tedix-cli-session`; choosing a slug does not mint or replace the
subsequent MCP OAuth PKCE grant.

The shared login, onboarding, organization selection, CLI authorization, and
inbound consent presentation is called **Tedix Identity**. It is an OS mode,
not a second application, and does not merge the distinct OS, CLI, CMS, Docs,
or OAuth credential boundaries.

Tedix and a tenant application can remain open in separate tabs without a global tenant
switch, and each surface renews through the single auth-host owner during the
last 60 seconds of its session. Refresh cookies live only on
`auth.tedix.dev` — the broker rotates its own HttpOnly `TEDIX_DSR`, with
Descope's `DSR` as a bootstrap-only input. The
[session broker](../session-broker/README.md)
owns rotation and the Descope-readable cookie twin.

## Personal Agent Protocol discovery

The Worker serves the Personal Agent Protocol 1.0 draft discovery document at
`https://{organization-host}/.well-known/poppy.json`. An organization admin
publishes its MCP channel through `organizations.update`, preserving existing
metadata and adding `metadata.personalAgentProtocol`:

```json
{
	"domain": "team.example.com",
	"mcpUrl": "https://mcp.example.com/mcp",
	"description": "Shared project information, tasks, and results"
}
```

`domain` must match the provisioned OS hostname that serves the document.
The name comes from the current organization row. Only the configured MCP
channel is advertised by default. `extensions` lists `operations` version 3,
`disclosures` version 1 and `links` version 1, each only when the settings
contain something that uses it (see `apps/mcp/README.md`). Browser joins are
not offered. Missing or invalid configuration, a different hostname, and offboarding organizations return 404.
The central launcher never publishes an organization's discovery document.
Configuration stays in the organization row's metadata; no schema migration or
tenant code is needed.

## Development

```sh
bun install
bun run --cwd apps/os dev
bun run --cwd apps/os test
bun run --cwd apps/os type-check
bun run --cwd apps/os build
```

`bun run --cwd apps/os dev` is the fixture-backed, no-login UI loop. Use
`http://member.localhost:3010` to open the sample company as Sam Rivera, an
ordinary member, and `http://localhost:3010` for the default owner view.
Both use fictional data. Use `tenant.localhost:3010` to exercise tenant host
resolution without cloud data.

Fixture mode serves a fictional sample company ("PricePilot") from
`dev/demo-pack/`: Activity, Decisions with 36 pending cards with decided history, tedis,
workspaces and memory facts. Dates are shifted onto today when the server
starts, and a pack older than a week is rebuilt. The shell shows a **Sample
data** badge, and sending or scheduling is refused with a clear message
(`@tedix/api-contract/utils/demo-sending-gate`). `bun run-local --demo` seeds
the same pack into the local Postgres and sets `TEDIX_DEMO_SENDING_OFF` on the API. Set
`TEDIX_OS_FIXTURE_PACK=classic` to get the original fixtures back.

For isolated API and database behavior, run `bun run-local` from the repository root.
Its default mode uses local state and no model credentials.

The chat inside a workspace talks to that workspace's own object over a
WebSocket at `/workspace/{id}/chat` (`src/lib/workspace-chat-client.ts`). The
local lane has no workspace objects, so start the stand-in next to `run-local`:
`bun run --cwd apps/os dev:workspace-mock`. It answers on port 8793 with the
same event stream (steps, tokens, approvals) and the OS Worker forwards the
socket to it.

To try the local survey exercise, save a fictional Sheet in the workspace
with **Score**, **Team**, and **Comment** in row 1 of its active tab.
In workspace chat, enter `Analyze the survey` followed by the Sheet's link.
The stand-in reads the latest saved version and uses keywords to group the
comments, count them by theme and team, and cite the exact version and cells.
Save five more answers in the Sheet and send the same prompt again. The new
reply uses the new version, and the earlier links still open the original
version. Use the same `TEDIX_LOCAL_OS_PORT` for the stand-in and `run-local`
if you change the default.

The sample-data server (`bun run --cwd apps/os dev`) needs no stand-in. Search
for `Cypress` to find a sample workspace chat, a task comment, folders and an
older receipt file by Alex. You can also upload a new file locally; uploads are
kept in memory until the fixture server restarts. The sample chat refuses new
messages.

### Test email sign-in

Use an isolated Tedix OS installation with a non-production Descope project.
Provision a test-only user whose passwordless sign-in sends a direct magic
link, and route that project's test email to a dedicated [Mailpit](https://mailpit.axllent.org/)
instance. Use an inbox with no forwarding or link scanning and a separate test
address for each concurrent runner. Keep the SMTP ingress restricted to the
test mail sender. Configure a retention limit so fewer than 50 messages match
each test address and sender.

With Playwright Chromium installed, run from the repository root:

```sh
TEST_SIGN_IN_OS_ORIGIN=https://os.example.test \
TEST_SIGN_IN_MAILPIT_ORIGIN=http://127.0.0.1:8025 \
TEST_SIGN_IN_EMAIL=browser-check@example.test \
TEST_SIGN_IN_SENDER=sign-in@example.test \
bun run --cwd apps/os test:browser:email-sign-in
```

For remote Mailpit, use HTTPS and supply its Basic authorization header through
the runner's secret `TEST_SIGN_IN_MAILPIT_AUTHORIZATION`. The test starts with a
signed-out browser, waits for a fresh message to that test address, opens the
email link in the same browser context, and checks the broker reports that
exact identity. It exits without printing the link or saving browser state.

### Check a production test Workspace chat

Provision a dedicated browser agent seat in a test organization and give it
access to a test Workspace with the workspace agent enabled. Route only the
seat's direct magic-link email to a private HTTPS Mailpit inbox. Provide the
same `TEST_SIGN_IN_EMAIL`, `TEST_SIGN_IN_SENDER`,
`TEST_SIGN_IN_MAILPIT_ORIGIN`, and `TEST_SIGN_IN_MAILPIT_AUTHORIZATION` settings
through the runner's secret store. Set `OS_CHAT_CHECK_TENANT_SLUG`,
`OS_CHAT_CHECK_TENANT_ID`, `OS_CHAT_CHECK_SUBJECT` (the test seat's Descope user
ID), and `OS_CHAT_CHECK_WORKSPACE_ID` in the runner configuration.

Run `bun run --cwd apps/os test:browser:workspace-chat-check` with Chromium
installed. The check opens a new chat through the normal Tedix OS sign-in,
verifies the seat and tenant before sending, then checks the result in both the
script activity and the reply. It prints a conversation link, turn ID, and
the synthetic result for Work evidence.

## Build configuration

The SPA bakes its public identity into the bundle at build time and has **no
Tedix Cloud default**. `dev/build-config.ts` resolves each value in this order
and fails the build, naming the missing variables, when none applies:

| Variable                         | Meaning                                | Local-lane sentinel          |
| -------------------------------- | -------------------------------------- | ---------------------------- |
| `TEDIX_BUILD_API_URL`            | Direct API origin for bearer calls     | `http://localhost:3030/api`  |
| `TEDIX_BUILD_DESCOPE_PROJECT_ID` | Descope project of this installation   | `local-development-disabled` |
| `TEDIX_BUILD_DESCOPE_BASE_URL`   | Descope base URL (auth host)           | `http://127.0.0.1:9`         |
| `TEDIX_BUILD_OS_URL`             | Canonical HTTPS origin of this OS      | `https://os.tedix.dev`       |
| `TEDIX_BUILD_SESSION_BROKER_URL` | Canonical HTTPS origin of session auth | `https://auth.tedix.dev`     |

1. The `TEDIX_BUILD_*` environment variable, when set.
2. The sentinel above, only in the isolated local lane (`bun run-local`, which
   sets `TEDIX_BUILD_LOCAL_DEMO_ENABLED=true`) and the fixture dev server.
3. The text bindings of `cloudflare.config.ts` for the build mode (`API_URL`,
   `DESCOPE_PROJECT_ID`, `DESCOPE_BASE_URL`, `OS_URL`, `SESSION_BROKER_URL`),
   the same non-secret Worker config `src/worker.ts` runs on. This is how a
   plain production `bun run build` gets its values. The checked-in config
   carries the `configured-via-private-overlay` placeholder, which counts as
   unset.
4. The managed origins, `https://os.tedix.dev` for `OS_URL` and
   `https://auth.tedix.dev` for `SESSION_BROKER_URL`, only when the resolved
   `DESCOPE_BASE_URL` is `https://auth.tedix.dev`.

Outside the local lane, `OS_URL` and `SESSION_BROKER_URL` must be canonical
HTTPS origins (no port, path or credentials) that differ from each other.
`SESSION_BROKER_URL` must equal `DESCOPE_BASE_URL`, and the two managed origins
cannot be mixed with custom ones.

`TEDIX_BUILD_DESCOPE_STYLE_ID` stays optional and env-only; empty means the
project default.

## Frontend stack

- **Application model:** client-rendered React application. The Worker owns
  hostname, session, API, MCP, collaboration, and asset routing; it serves the
  same route shell for browser navigation.
- **Routing:** TanStack Router file routes generated from `src/routes`, with
  automatic route splitting, nested auth/session/tenant layouts, typed search,
  loader prefetch, scroll restoration, and global pending/error/not-found
  boundaries.
- **Server data:** TanStack Query over oRPC. Contract-backed reads and cache
  writers share one generated `osQuery` namespace per domain through
  `src/lib/os-query-options.ts`; `scripts/lint-os.ts` rejects handwritten
  query-key literals. The API remains canonical; Query is a browser cache and
  live projections reconcile by invalidating or replacing generated keys.
- **UI:** Cloudflare Kumo behind app-local `src/components/kumo/*` adapters,
  including shared `Page`, `PageHeader`, and `PageActions` composition.
- **Live editing:** the operational-transformation (OT) `CollabRoom` and browser-only editors are explicitly
  owned, disposed on navigation, and committed through canonical revision
  contracts.

Tedix OS intentionally does not use TanStack Start today. It is an authenticated,
editor-heavy workspace whose useful state begins after session establishment.

## Architecture

See the public [Cloudflare architecture](../../docs/public/cloudflare-architecture.md)
for the API, runtime, storage, and frontend boundaries.

## Decisions

Decisions accepts critical approvals, opportunities, owned strategy choices and
near deadlines. Routine filing, delegation and tool writes remain in Activity.
The versioned `deck-routing.v1.json` asset supplies the rules; a Decisions gadget's
`config.routing` can override them. Routing receipts use the existing personal
learning ledger. Repeated negative usefulness signals can move a valuable
class back to Activity; critical boundaries remain visible.

To operate from workspace chat, ask: "Refresh my deadline decisions and show
the source task and draft before I decide." Discover `refresh_decision_sources`
(`workInteractions.refreshDecisionSources`, `mcp:messaging.write`); it accepts
only the authenticated person and scans their owned unfinished Work. Decisions
refreshes this source when the tab opens or comes back and after Work or an
approval changes, at most once every two minutes. A date produces one
card per task. Personal-agent findings marked `proposal` produce an owner card;
FYIs stay in Activity. Factory sheets must declare a valuable Type, such as
`opportunity` or `relationship.followup`, to enter Decisions.

A follow-up card's `create_owner_task` choice creates a proposed task assigned
to the person who answered. The draft and source stay on that task; sending
remains that person's next step. Source creation, a saved answer, task creation
and an external send are separate outcomes.

**Not now** skips a card for the current visit. **Snooze…** hides an open card
on the server until tomorrow at 09:00 in the browser's time zone or a chosen
future time. Its answer stays open; source expiry still applies. The context
strip can show the latest resolved decision addressed to the same person on
the same project, Work Item, or cited source.

Reading the deck writes missing card summaries in the background, at most three
per read. Failed generations are retried on a later read.

## Card feedback

Select draft text to add quote-anchored comments, or press `C` for whole-card
feedback. Three wording chips and one free line form a batch; sending the
batch requests a rewrite from the card's owner and leaves the decision open.
Review the agent's summary and inline diff, use **Keep original** per paragraph,
and open **Versions** in **Why this** to compare or restore versions. Restore
appends a version. Approval and sending remain separate actions.

**Always do it this way** saves a personal wording rule. **Not true** removes
that rule from future writing context; **Keep** confirms it. Style preferences
cannot change facts, recipients, dates, amounts, consent or authorization.

From workspace chat, ask "Make this card shorter, keep the dates, and show the
versions before I decide." Discover `request_card_changes`
(`workInteractions.requestCardChanges`, messaging write scope) and
`list_card_versions` (`workInteractions.listCardVersions`, messaging read scope).
The former accepts one instruction with optional chips and quote anchors; the
latter returns saved versions, the agent's summary, a plain-text unified diff
and unresolved comments. The addressed person owns feedback and personal
rules; only the producing agent can submit its rewrite with the matching
response id. No tool approval implies an external send.

## Web Push

When the API installation supplies all three optional `VAPID_PUBLIC_KEY`,
`VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` credentials, Settings offers a device
opt-in. The browser permission prompt opens only after the person clicks
**Enable notifications**. On iPhone, use the installed Home Screen app.
Without those credentials the API reports push disabled and runs continue.
Credential provisioning and managed release remain private ops work.

Push uses fixed approval, input-needed and person-started completion text;
conversation content never becomes notification text. Tapping opens Decisions
on the subscribing origin. Muting a Workspace suppresses run updates from it,
and muting a project suppresses run updates in its linked Workspaces; both
retain approvals, and any linked muted project quiets a shared Workspace.
Visible chats suppress push using a 60-second visibility lease and a final
service-worker check. The worker caches no application data.

Subscriptions, visibility and mute settings use the existing `user_configs`
store, scoped to the person and organization. Delivery rechecks membership,
conversation access and private Workspace visibility, and removes expired
subscriptions after a provider 404 or 410. Delivery is best effort after a
newly persisted event; it is not an exactly-once delivery guarantee. The unit
and fixture checks do not establish real provider or installed-device delivery.
