---
sidebar:
  order: 50
title: "MCP app platform"
topic: "Platform"
resource_type: guide
description: "Connect AI assistants to tools and applications through MCP."
summary: "Public overview of the Tedix MCP application platform"
read_when:
  - Connecting tools to Tedix
  - Understanding tenant-scoped MCP applications
visibility: public
---

# MCP app platform

If your team needs to connect a tool to a Tedix assistant, this guide explains
how applications provide that access while keeping each organization's data
and permissions separate.

First, connect your assistant using
[Use Tedix in ChatGPT, Codex and Claude](./learning-paths/first-plugin.md).
This page explains how to connect tools and applications to Tedix.

## Tenant-scoped connections

A shared application definition can be connected separately for each
organization. Credentials and policy remain tenant-scoped, so installing the
same integration for two customers does not mix their data or authority.

### Choose an account for one call

Ask your assistant to use the account by name. When a tool lists
`_tedixAccount` in its input, the assistant can look up the account with
`get_connections_overview` and pass its `connectionInstanceId` for that call.
The connector's existing access and approval rules apply. If the selected
account is unavailable or access is denied, the call stops and you can choose
another account. Leaving the field out uses the app's default.

## Configured at runtime

Tedix applications use saved settings that persist over time. Tool descriptions,
required permissions, identity rules, and interface components can change
without releasing separate software for every organization.

### Share provider tools with Poppy agents

To offer a connected provider through Poppy, first install its catalog tools
in an app owned by your organization. Use that public app's `/mcp` address
as `personalAgentProtocol.mcpUrl` in the organization's settings. The
organization's `/.well-known/poppy.json` then lists the Tedix app, where each
signed-out request passes the Poppy Session check before tools can run.

A Poppy Session proves an agent's identity; it does not sign the agent into
an organization account. Public apps cannot use organization credentials by
default. A connection administrator can explicitly allow selected tools in
the app's `mcpConfig`:

```json
{
	"authMode": "public",
	"poppyConnection": {
		"providerId": "shop_catalog",
		"mcpServerUrl": "https://catalog.example.com/mcp",
		"tools": { "search_products": "search" }
	}
}
```

The `tools` map pairs each installed app tool ID with its upstream tool name.
Each tool must use the MCP transport, the same provider and server address,
and tenant-scoped connection authentication. The tool's normal public-access
settings must also permit signed-out calls. Personal credentials and
client-credentials exchanges are not available through this allowance. To
select a named organization account, set the same `connectionInstanceId` on
the allowance and the tool's connection authentication.

Existing connection consumer and resource restrictions still apply. The server
checks the saved allowance on every credential lookup, so removing it blocks
further provider calls. Publishing the app does not prove the provider works:
test a valid Session and confirm that a missing or invalid Session cannot
reach the provider.

### Ask for approval before an action

You can let a person's own agent start an action, such as an exchange or a
cancellation, and have Tedix wait until the person's agent approves the exact
terms. An owner or admin lists the tools in the organization's settings through
`organizations.update`:

```json
{
	"personalAgentProtocol": {
		"operations": {
			"tediId": "<tedi-that-keeps-the-approval-history>",
			"tools": {
				"exchange_item": {
					"action": "Exchange an item on an order",
					"expiresInSeconds": 1800,
					"repeatSafe": true
				}
			}
		}
	}
}
```

Add this next to the settings you already have. Each key under `tools` is the
tool's ID in your public app. `action` is what the person reads, so say plainly
what will happen. An approval holds for 15 minutes unless you set
`expiresInSeconds` (60 to 86400).

1. The agent calls the tool. Nothing happens yet. Tedix answers with the
   action, the tool and the exact inputs.
2. The person, or the agent on the person's instruction, approves those terms.
   The agent sends the same call again with the approval.
3. Tedix performs the action once and gives the agent the result. Sending the
   approval again returns the same result.

If the inputs or the tool's settings changed, or the approval ran out, the agent
gets new terms to approve. An agent that does not support approvals gets an
error, and nothing is changed.

Sometimes the shop or service behind the tool does not answer in time, and
nobody knows whether the action happened. Tedix then tells the agent to try the
same approval later. Set `repeatSafe` to `true` only if that service returns its
first result when it receives the same `Idempotency-Key` header again. Tedix can
then safely send the action once more. Without it, Tedix never sends the action
a second time, and a person has to check with the service.

Only tools that call an outside service or a connected MCP server can be listed.
Tools that charge a payment cannot. Listing a tool is your organization's
permission for approved agents to use it, so no owner approval is asked for each
call. An approval is what the agent says the person decided; Tedix records it
with the agent's identity, the terms and the result, but it is not a signature
from the person.

### Add notices and pages to Company Agent answers

Your Company Agent can attach a notice, such as an allergen warning, or a page,
such as your return policy. Add them to `companyAgent.messageContent`:

```json
{
	"disclosures": {
		"nuts": { "text": "Contains peanuts." },
		"tax": { "text": "Prices include tax.", "always": true }
	},
	"links": {
		"returns": {
			"url": "https://shop.example.com/returns",
			"title": "Return policy"
		}
	}
}
```

The agent picks the ones that fit its answer and cannot add any others. Set
`always` for a notice that must come with every answer the agent writes. A
person's agent that supports notices and pages receives them separately. Any
other agent gets them in the text of the answer. Conversations that are already
open keep the notices and pages they started with.

### Read Poppy door traffic

Workspace apps can declare the read tool `audit.list_poppy_door_requests`
and call it with `{ "appId": "<public-app-id>", "limit": 50 }`. The limit
defaults to 50 and may be 1–200. The reader needs analytics read access;
the organization comes from their authenticated context, never the input.

The result's `requests` are newest first. Each row has `time`, verified
`client_id` or `"unidentified"`, `method`, `tool`, `refused`, `outcome` and
`httpStatus`. It includes signed-out requests to the public app's `/mcp`
door, including `tools/list` and refusals such as `invalid_session`,
`version_unsupported` and `rate_limited`. An unverified caller is always
unidentified, even when it claims a client ID. Unknown methods and tool names
are not copied from arbitrary request text.

The feed contains no tokens, keys, Session IDs, user or agent IDs, arguments
or response content. Traffic starts when the feature is deployed; it does
not reconstruct earlier requests. Audit delivery can briefly delay a row.
`outcome: "accepted"` means the server accepted the request for later work;
`"unknown"` means the response could not be classified. Neither proves that
the requested work finished.

## MCP and durable work

MCP calls can participate in durable Tedix work:

- tools are attributed to the worker and run that used them;
- long-running operations can return durable task identifiers;
- policies can require confirmation before sensitive mutations;
- a run that reads a source marked sensitive (a tool with `sensitiveData`,
  or a connection classified `restricted`) is locked: it cannot publish,
  share, or post outside the organization and gets no automatic approval
  until an owner or admin reviews it and clears the lock
  (`clear_run_sensitive_data_latch`); the clear is an audit event;
- results can be attached to rationale and audit records.

MCP provides the connection. Tedix adds organization-specific identity,
access controls, long-running work, and audit records.

A tool that requires an organization role can declare `requiredRole` in its
`meta["com.tedix/policy"]`: use `"owner"` or `"admin_or_owner"`. Discovery
includes the requirement, and the approval card tells the person which role
can run the call. An approved call uses the active approver's role for that
exact call, with only the tool's required scopes. An owner or admin calling
directly under their own login does not receive a separate approval addressed
to themselves; calls from an agent keep their approval requirements. A tool
that requires an owner refuses an admin's direct call and runs only on an
owner's approval. The approver must still be an active owner or admin when
the approved call runs.

An agent working on a Work task can ask a person to approve one exact call.
Approving runs that call right away. If the run is cut off before the call
reaches the tool, Tedix runs it again within about 12 minutes. A Work update
that keeps its title, description, outcome, owner, reviewer, risk and project
unchanged, such as a restart or a new priority, keeps the approval valid.
Changing any of those voids it, and the agent has to ask again. When an
approved call does not run, the approval shows why, and Tedix adds a comment
to the Work and wakes the agent that is waiting for the result.

When an agent session works under your own login, a call through a connected
provider can also wait for your approval. Approving it yourself in Tedix OS
runs that call with your current connection access. If another owner approves
it, it does not run, because an approver never lends their access to your call.
When an approved call shows that the requester has to send it again, nothing
reached the provider. To send it again safely:

1. Dismiss the failed request in Tedix OS.
2. Read the current state from the provider, and build the call from that.
3. Send the call as a new request, and approve it as the person who sent it.
4. Read the provider again to confirm the change.

The call's result stays private to the person who started it. The agent that
asked can also read it while it holds the current Attempt of that Work, so
the Attempt that resumes after the approval continues from the result
instead of asking for the same call again. Other agents, including other
Work on the same runner, see only that the call ran.

## Optional Interaction reply events

An MCP app can opt into `work.interaction.responded` using
`mcpConfig.interactionEvents: true`. This adds MCP 2.0 event discovery,
polling and webhook subscriptions on the authenticated MCP endpoint. Polling
uses a messaging read scope (`mcp:messaging.read`) and optional `request_id`,
`work_item_id` and `responder_type` filters. Each webhook subscription
requires an exact organization and Interaction request ID, human OAuth access,
and a verified public HTTPS callback. Notifications contain saved record IDs;
the host retrieves the answer through the existing read tool.

Delivery uses signed callbacks, duplicate suppression and bounded retries. Access is rechecked before delivery.
Subscriptions expire no later than the credential; the host must refresh them.
Webhook notifications are not replayed, and a saved answer is not guaranteed
to produce one. If you miss a notification, read the request; a successful
callback acknowledges receipt, not task completion.

OpenAI currently supports these events in ChatGPT Work on web, desktop Work with
Cloud selected, and dots. Local Codex desktop wake-up is not proved by this
integration. Local context hooks remain optional and require host trust; native
Codex Goals own continuation of executable work. See [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events).

### Poll Work and skill-run events

The same flag also adds ledger events to `events/list`:
`work.item.state_changed` (accepted, completed, cancelled, Attempt settled or
expired, registered lane stale),
`work.item.created`, `work.item.assigned` (created with, or moved to, an
executor; filter by `executor_id`), `work.item.closed` (completed or cancelled),
`work.approval.requested`, `work.item.commented`,
`work.interaction.requested` and `skill.run.failed`. Each poll needs human OAuth
that selects `organization_id`, plus a Work read scope (`mcp:work.*`) or, for
skill runs, a skills scope. Reads come from the organization's own ledgers, so
an agent never sees another organization's events. Payloads carry IDs and
enums only. Comment events omit bodies and metadata; Interaction request
events omit subjects, prompts and metadata. Filter comments by `work_item_id`
and `author_type`, or requests by `work_item_id`, `target_id` and `kind`.
Reply events (`work.interaction.responded`) can also be polled with a messaging
read scope (`mcp:messaging.read`), filtered by `request_id`, `work_item_id` and
`responder_type` (`user`, `tedi` or `external_agent`). Reply payloads contain
only organization, request and response IDs. Re-read the record before acting.

`home.run.finished` reports `completed`, `failed` or `needs_input` (an approval
pause or unanswered Home question/handoff) for a Home run or delegated child. It requires a messaging read scope.
Claude and Codex channels filter this feed to the verified owner-host session
that started the run. Every delivery rechecks that the session owner is an
active member with chat access and checks the canonical conversation grants:
private chats reach
their owner and shared readers, never other members merely because they belong
to the organization. Child events use the parent Home conversation's grants,
including multi-tedi plan branches. Payloads contain organization, conversation,
run and optional parent-run IDs plus status; titles and answers stay out of the
feed. Filter with `conversation_id` to follow one chat.

Claude and Codex channels deliver these events as `Home finished: <title>` with
the run ID. They read the title through the existing authorized Home list.
Use `tedix run <id>` to read the result; a delegated child ID resolves to its
Home parent and child evidence. Run a channel before starting the turn; its
initial cursor starts from now. The channel supplies its Claude or Codex session
identity automatically. Use `--param conversation_id=<id>` only when you also
want to follow one Home chat.

```sh
curl -s https://<app-host>/mcp -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: events/poll" -d '{"jsonrpc":"2.0","id":1,"method":"events/poll",
  "params":{"name":"work.item.state_changed","cursor":null,
  "arguments":{"organization_id":"00000000-0000-4000-8000-000000000001"}}}'
```

A `null` cursor starts from now and returns a fresh `cursor`. Store it and pass
it on the next poll. Poll again at once while `hasMore` is true, otherwise
after `nextPollMs`. Neither Claude Code nor the Codex CLI polls MCP events
for a custom server today; `tedix channel` (below) polls for either. Without
the webhook opt-in below, `events/subscribe` answers `-32026` for every
pollable event except `work.interaction.responded`, and always for
`lane.requested`; reply webhooks still require an exact request. Discovery lists the
extension as `io.modelcontextprotocol/events` under `capabilities.extensions`.

`events/list` also re-exposes the upstream event types the organization's
connected apps ingest (the events a skill subscribes to in
[skills, flows and workflows](skills-flows-workflows.md)). Pass
`organization_id` in the list `params` to see them; each appears with
`delivery: ["poll"]`, `trust: "untrusted"` and `source: "mcp_events"`. The
list is filtered by every connection's consumer grants, access is re-checked
on each `events/poll`, and payload data stays wrapped in the untrusted fence
the ingest wrote — poll with the event name and `organization_id` just like
the ledger events, optionally adding `subscription_id` to follow one
subscription.

### Deliver events into a Claude Code or Codex session

Claude Code starts a turn on a channel message from a local stdio MCP server,
not on an event from a remote server. `tedix channel claude` is that server: it
polls these events with your stored login and sends each one to the session
as a short ID-only notice. Register it in `.mcp.json`:

```json
{
	"mcpServers": {
		"tedix-events": {
			"command": "tedix",
			"args": ["-w", "connect", "--organization", "<slug>", "channel", "claude"]
		}
	}
}
```

Start an interactive session with
`claude --dangerously-load-development-channels server:tedix-events`; channels
are a Claude Code research preview and do not load with `claude -p`. Name
events after `claude` to limit them, and add `--param work_item_id=<uuid>` (or
another `inputSchema` key) to filter.

The Codex CLI has no inbound path for a local thread.
`tedix channel codex <thread-id>` runs until interrupted and sends each batch
of events to that thread through `codex queue`; when no Codex window takes it,
the thread resumes headless with `codex exec resume` in the current directory.
The same filters apply. ChatGPT Work receives these events by webhook instead
(below).

### Subscribe to Work and skill-run events by webhook

Set `mcpConfig.eventWebhooks: true` next to `interactionEvents` to let hosts
subscribe to the same ledger events instead of polling. `events/list` then
shows `"delivery": ["poll", "webhook"]` for them. A subscription needs the
same human OAuth grant and read scope as a poll, a public HTTPS callback that
echoes the verification `challenge`, and a `whsec_` secret of 24 to 64 bytes:

```sh
curl -s https://<app-host>/mcp -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: events/subscribe" -d '{"jsonrpc":"2.0","id":1,
  "method":"events/subscribe","params":{"name":"work.item.state_changed",
  "arguments":{"organization_id":"00000000-0000-4000-8000-000000000001"},
  "delivery":{"mode":"webhook","url":"https://hooks.example.com/tedix",
  "secret":"whsec_<base64 of 32 random bytes>"},"ttlMs":3600000}}'
```

The result carries `id`, `cursor` and `refreshBefore`. The lease lasts at most
24 hours and never outlives the bearer. Send the same request with a fresh
token before `refreshBefore` to renew it; renewal keeps the delivered
position. Pass a `cursor` from `events/poll` to resume from it. Send
`events/unsubscribe` with the same `name`, `arguments` and `delivery.url` to
stop.

Tedix checks for new events every two minutes. Before each pass it rechecks
the token, consent, organization membership, selected organization, read scope
and the app opt-in. If the person has lost access (token revoked, consent or
grant withdrawn, or removed from the organization), nothing is sent and the
subscription is marked unhealthy on that pass. It does not restart when access
comes back; the person must subscribe again. If the check itself cannot be
reached, nothing is sent and the pass is retried. Each event is a POST signed like the
Interaction reply event (`webhook-id`, `webhook-timestamp`,
`webhook-signature: v1,<base64 HMAC-SHA256 of id.timestamp.body>`). The body is
`{eventId, name, timestamp, data, cursor}`.

Delivery is at least once, so deduplicate on `webhook-id`. A failed page is
retried with backoff from two to 30 minutes. After six failures in a row, or a
`410`, the subscription is marked unhealthy and delivery stops. Events from
that period are dropped; subscribe again to restart from now. Each
subscription receives at most 300 events per hour, and later events wait for
the next hour. A caller can hold 20 subscriptions per organization.

### Stream events by push

`events/stream` delivers the same ledger events by push over an open SSE
response instead of `events/poll` round-trips. `events/list` shows
`"stream"` in `delivery` for every pollable event. One request follows up to
20 feeds; each entry takes the same `name`, `arguments` and `cursor` as a
poll, so a `cursor` from `events/poll` resumes exactly where it left off:

```sh
curl -N -s https://<app-host>/mcp -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Accept: text/event-stream" -H "Mcp-Method: events/stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"events/stream","params":{"subscriptions":
  [{"name":"work.item.state_changed","arguments":{"organization_id":
  "00000000-0000-4000-8000-000000000001"},"cursor":null}]}}'
```

The stream opens with a `notifications/subscriptions/acknowledged` echo of
the accepted feeds, then pushes one `notifications/events` message per
ledger page: `{subscription: {name, arguments}, events, cursor, hasMore}`.
A `null` cursor starts from now. The stream revalidates the bearer, consent
and read scope on every pass — access that has ended stops delivery — and
closes with a `resultType: "complete"` frame when it cannot continue;
reopen it with the last delivered `cursor` values. A CLI, the desktop app,
or a local tedi can hold this response directly; `tedix channel` uses it
when the gateway offers it and falls back to polling otherwise.

## Native catalog tools

Every Code Mode organization gateway offers two built-in tools:
`search_native_tools` (`catalog/search`) and `get_native_tool_schema`
(`catalog/describe`). The `tedix work` commands use them to find Work tools in
one call. Only these built-ins use the `catalog` transport; the gateway ignores
stored tools with `transport: "catalog"`. Search accepts query, namespace,
bounded paging, and schema inclusion options; describe accepts an exact
`namespace.tool` callable. Read search matches from `results` and page using
`meta.pagination`. Pass `detail: "full"` for the additional namespace index.
These operations use the same request-local tool
discovery as Code Mode without creating a separate isolated tool runner.
Discovery reports whether a tool is authorized to run; it does not grant
permission.

In Code Mode, `discover.describe("namespace.tool")` returns the full input
schema, description and annotations. Output schemas are omitted by default to
keep the result small. Use
`discover.describe({ callable: "namespace.tool", includeOutputSchema: true })`
when you need the output schema. Add `format: "ts"` to get the tool as one
TypeScript declaration (its inputs and result type) instead of JSON. Native
`catalog/describe` includes the input and output schemas by default. Pass
`includeOutputSchema: false` for the input schema and a compact result type,
or `detail: "full"` for the schemas and the rendered result type together.
Native CLI Work commands validate results against the output schema.

Both tools need `mcp:catalog.read`, which organization members get with app
read access. Gateway `toolScopes` cannot change that. Search only reveals tool
names: each result says whether you may call the tool, and every call is checked
again. The compact gateway lists the pair to callers that hold the scope. Gateways
in Descope policy mode and the multi-organization Connect surface do not offer
the pair; Connect answers a selected organization through that organization's
gateway. The stateless lane still omits `ask`.

Catalog operations execute synchronously in the original caller context;
async-task replay and executable code inputs are refused. Arbitrary Code Mode
programs still run in a fresh, anonymous, isolated environment with no ambient
network access. Native catalog calls can still use the existing discovery API
and ranking services.
