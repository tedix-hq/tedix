---
sidebar:
  order: 60
title: "Skills, automations, flows, and runs"
topic: "Platform"
resource_type: guide
description: "Choose the right Tedix execution surface, run a one-off flow, and inspect durable evidence."
summary: "Public guide to reusable skills, scheduled automations, one-off flows, and durable runs"
read_when:
  - Choosing between a skill, an automation, a flow, or a run
  - Moving multi-step MCP work out of an agent context window
  - Inspecting durable execution and engine health
visibility: public
---

# Skills, automations, flows, and runs

Tedix runs reusable skills, scheduled automations, and one-off flows on one
durable execution engine. The words describe different user intent; they are
not competing systems. Internally the engine is still called the skill-workflow
engine, and the read-only `tedix workflow` command keeps that name.

## Choose the surface

| Concept    | Meaning                                                                                                                                                      | Use it when                                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Skill      | A persistent, revisioned procedure. It may contain guidance only or include an executable script (`scripts/workflow.ts`).                                    | The organization should reuse, review, schedule, or improve the capability.                                             |
| Flow       | A one-off author-and-run convenience. A file-authored flow creates an ephemeral draft executable skill and runs it through the same engine.                  | You need several MCP or platform steps once, without replaying their intermediate data through an agent context window. |
| Run        | One durable execution of a pinned executable-skill revision, with status, steps, approvals, artifacts, costs, and terminal evidence.                         | You need to inspect what actually happened.                                                                             |
| Automation | A skill that runs on a schedule ("every morning at 08:00, do this"). Automations are ordinary skills with a schedule attached; there is no separate builder. | Work should happen without anyone starting it.                                                                          |
| Engine     | The durable execution engine and its definitions. Tedix owns static platform definitions; organizations own dynamic executable-skill definitions.            | You are observing engine definitions, health, or history through `tedix workflow`.                                      |

There is no separate automation builder. Author a reusable executable
skill, schedule it as an automation, use a flow for one-off work, or change a
static platform definition in Tedix source.

### Reconnect a selected account during a run

A missing credential for an explicitly selected account can hold a run. Each
reconnect wait lasts up to 24 hours, with at most three checks per operation.
Run detail offers **Open connections** and **Check connection
and continue**. The server verifies the same account and required scopes before
waking the pending operation; it never substitutes another account. Earlier
completed steps remain complete. A wait is shown as running with a waiting gate,
not as a native engine pause.

Recovery is limited to a step whose first and only MCP operation failed before
execution, with no direct network calls already started. Put independent
provider operations in separate `step.do` callbacks. Approval requirements,
policy denials, lookup outages, unselected default accounts, and steps with
already-started effects do not become reconnect waits. A connection change or
revocation still takes effect at the next credential lookup. Recovery does not
grant background access to personal accounts.

One provider call per `step.do` also keeps failures legible: a retry repeats
only the failed call, and the error names that call's own cause. A tool that
already answered earlier in the run and then fails reports
`MCP_TOOL_LOST_MID_RUN` with the provider's error (rate limit, timeout or an
expired tool list), not `MCP_NAMESPACE_UNAVAILABLE`.

### Save large Outputs from a skill

Each MCP request body can be up to 4 MiB (4,194,304 bytes), including the
JSON-RPC envelope and tool arguments. A stored Output revision can hold up to
8 MB (8,000,000 bytes) of UTF-8 JSON content, with images stored separately.
To update a large sheet or other Output, call `env.MCP.os.patch_os_output`
with only the parts that changed. Keep each patch request within 4 MiB.

## Run a one-off flow

Create `plan.ts`. The leading `/* tedix */` block is the skill manifest and
declares the exact MCP methods the flow may call:

```ts
/* tedix
name: audit-tool-annotations
description: Count tools available to this organization.
capabilities:
  mcp:
    app_config: [list_app_tools]
*/
export default {
	async run(event, step, env) {
		const tools = await step.do(
			"list",
			{
				timeout: "60 seconds",
				tedix: {
					purpose: "Count the tools available to this organization.",
					inputs: [{ name: "run request", source: "event.payload" }],
				},
			},
			() => env.MCP.app_config.list_app_tools({ limit: 200 }),
		);
		return { count: tools.length };
	},
};
```

The optional `tedix` block records the workflow author's declaration on that
step receipt. `purpose` is a short public description. `inputs` contains
explicit source references with an optional `name` and `sourceRevision`.
`usedNext` can list later step names that use the result. Do not add a source
revision unless the workflow has the exact value; Tedix does not infer missing
sources, revisions, actions, or private reasoning. This metadata is removed
before the native step runs and is not exposed for a step marked with sensitive
output.

The header is only for one-off `flow run` files; a recorded skill declares
its manifest in SKILL.md frontmatter and needs no header. Never write a
`*/` inside the header (a cron such as `*/5` ends the comment early); use
`0-59/5` or a comma list, or move the schedule to SKILL.md frontmatter.

Discover the exact callable and parameter schema before declaring a
capability; do not guess tool names. For unattended execution, run a reviewed,
activated skill:

```bash
tedix -w acme code \
  'async () => await discover.search({ query: "list app tools", limit: 2, includeParameters: true })'
tedix -w acme flow run --skill ACTIVE_SKILL_UUID --watch
```

The command returns a `skillId` and `runId`. Put large output in an artifact
and return its reference: only the bounded return value should enter the
caller's context.

`flow run --file plan.ts` records a draft tagged `flow-ephemeral`, then its
ordinary run is refused before dispatch. These drafts never run on a schedule
and auto-archive after 14 unused days. Draft workflows, including read-only
workflows, require a certification run started by a signed-in organization
owner or admin. That person can test an existing reviewed draft with
`flow run --skill DRAFT_SKILL_UUID --params '{"certification":true}' --watch`,
then activate it before agents, queues, or schedules run it unattended.
An agent or service cannot use the certification flag as owner authority.

In Code Mode, `flow.status` adds a `promotion` suggestion once a draft has
completed three runs. It only suggests asking an owner or admin to review and
promote the draft; it changes nothing.

Before you archive a skill, check what depends on it. `tedix skill show
SKILL_UUID` and the skill's Settings page in Tedix OS list its users under
"Used by": local runners that read it as their rules, schedules, factories and
linked Workspaces. A skill that is only read leaves no run history, so a quiet
skill is not always an unused one. Archiving is refused while a runner,
schedule or factory still uses the skill; stop those uses first. An archived
skill whose text has not changed goes back to its earlier state without a new
certification run.

Use the returned run identifier for readback:

```bash
tedix -w acme flow status RUN_ID --watch
tedix -w acme flow inspect RUN_ID
tedix -w acme flow list
```

Status shows a short summary of where the run is. Inspect is the detailed evidence
view for failures, steps, calls, retries, approvals, and artifacts.

## Save a flow and run it by name

In Code Mode, `flow.save` keeps a workflow module you wrote as a draft skill
tagged `code-saved`, without running it. Give it a name and, if the flow takes
input, an `inputs` JSON Schema for its params:

```ts
async () =>
	await flow.save({
		name: "daily digest",
		description: "Summarize yesterday's Work for one team.",
		source: DIGEST_WORKFLOW_SOURCE, // export default { async run(event, step, env) { ... } }
		capabilities: { mcp: { work: ["list_work_items"] } },
		inputs: {
			type: "object",
			properties: {
				team: { type: "string" },
				limit: { type: "number", default: 20 },
			},
			required: ["team"],
		},
	});
```

Then list, run and remove saved flows by name:

```ts
async () => await flow.saved({ query: "digest" });
async () =>
	await flow.run({ name: "daily digest", params: { team: "support" } });
async () => await flow.remove({ name: "daily digest" });
```

- `flow.saved` lists the saved flows you can read, newest first, with each
  one's `inputs`. Archived flows are left out.
- `flow.run({ name })` finds the saved flow by its name or slug and checks
  `params` against its `inputs` before anything starts. Missing or wrong params
  are refused with the schema in the error, and defaults are filled in. If two
  saved flows share a name, pass the `skillId` from `flow.saved` instead.
- `flow.remove` archives the saved flow. Only an organization owner or admin
  can remove one, and they can restore it later. Pass `acknowledgeUsedBy` when
  something still uses it.

The organization's normal rules still apply. Listing needs read access to the
skills library, and running goes through the same run admission as any skill: a
saved flow is a draft, so it needs a certification run by an owner or admin
(`params: { certification: true }`), then activation, before others can run it
unattended. A caller without access gets a one-sentence refusal, such as
`flow.remove refused: Archiving a skill requires a current active organization
owner or admin membership`.

## Reuse an executable skill

An existing executable skill is persistent and revisioned. Running it does not
create or change a draft:

```bash
tedix -w acme skill list
tedix -w acme skill show SKILL_UUID
tedix -w acme skill run SKILL_UUID --watch
tedix -w acme skill runs
```

`tedix flow run --skill SKILL_UUID --watch` reaches the same execution path;
`tedix skill run` is the clearer spelling when reuse is the intent. Promotion,
activation, and scheduling are separate steps that someone with the required
access takes, not automatic consequences of a successful flow.

## Call a tedi from a skill workflow

A workflow can ask its owning tedi to review findings or make a decision.
Declare `tedi: [run_tedi_turn, read_messages]` under `capabilities.mcp` in the
skill manifest, then use this pattern:

1. Send the request with `env.MCP.tedi.run_tedi_turn`, passing `text`, a
   `session_key` for this conversation, and a stable `client_request_id` for
   this request. Keep both identifiers so later steps can check the result.
2. If the call returns a pending receipt or times out, the turn may still be
   running. A timeout does not prove that the request failed or succeeded.
   Check for a reply before sending again; if you retry the same request,
   reuse its `client_request_id`.
3. Read `env.MCP.tedi.read_messages({ session_key: sessionKey, limit: 20 })`
   using the same session key. Check for an assistant reply to this request,
   not an older reply. Use separate `step.do` calls for reads and `step.sleep`
   between checks, with a fixed number of checks or a deadline.
4. If no matching reply arrives by that deadline, report that the result is
   still unconfirmed and keep the session key for follow-up. Do not treat an
   empty message list as a completed review.

Keep prompts short and bounded: send only the facts needed for the decision,
ask for a concise answer, and split large batches into smaller requests.
For example, review a few relevant excerpts rather than several full threads
at once. Longer prompts can take longer to answer; repeated sends do not
replace checking the original conversation.

The [research judge example](https://github.com/tedix-hq/tedix/tree/main/apps/skill-runtime/examples/research-judge)
checks every input thread ID, preserves valid verdicts from partial replies,
and splits missing judgments into smaller calls. The bridge retries an unknown
acknowledgement once with the same request ID. The example then splits an
unavailable batch and fails visibly if any singleton remains unjudged. Use
this pattern only for tool-free judgment; an action may still have happened
when its acknowledgement was lost.

## Start a skill when something happens

Ask a tedi in chat to run one of its workflow skills when an event happens.
For example, “Run PR Review when someone opens a pull request in
example/project, and run Inbox Triage when a new message arrives in the
Support Gmail inbox.” Name the account or repository so the tedi can find the
right connection. For Slack, name the channel the connected account can read.

The tedi uses `create_tedi_event_trigger` with its active workflow
skill revision and the exact organization connection. GitHub sends a signed
webhook. Gmail and Slack are checked every five minutes during normal service
operation, starting from the time the trigger is set up. The skill receives
the event's item ID and can use its own authorized tools to read the item.
Use `list_tedi_schedules` to see the triggers with the tedi's other schedules.

### Upstream MCP events

A tedi skill can run when a connected MCP app emits an event. Tedix supports
the draft MCP Events extension (SEP-3415). The extension is experimental, so
its field names may still change.

A tedi can set this up itself, without an admin or an approval, when it
follows named things. For example, a tedi that starts a run on a coding host can
ask to be woken when that thread's run ends. It calls
`create_tedi_event_trigger` with its own active workflow skill, the
organization's approved connection, and arguments that name what to follow:

```json
{
	"event": "mcp_event",
	"tediId": "TEDI_UUID",
	"skillId": "SKILL_UUID",
	"skillRevision": 1,
	"connectionInstanceId": "CONNECTION_INSTANCE_UUID",
	"providerId": "PROVIDER_ID",
	"appId": "APP_UUID",
	"eventName": "thread.run_settled",
	"arguments": { "threadIds": ["THREAD_ID"] }
}
```

Tedix checks the event every minute by default (`deliveryMode: "poll"`) and
wakes the skill at most 12 times an hour (`maxWakesPerHour`, up to 30). A
trigger with empty arguments, which would follow everything the app emits, is
refused.

To receive updates in a conversation, omit `skillId` and `skillRevision`.
The trigger uses the Home conversation that delegated to the tedi unless
you name another with `conversationId`. Choose the provider's event stream
for one run or thread. Set `followUntil` to the field and value that mark the
end of the run in that stream. For example, use
`"followUntil": { "field": "type", "equals": "run.finished" }` if the provider
uses that value in the terminal event's data.

Tedix wakes the tedi for each update within the wake budget. The trigger
turns off after the terminal event or one hour. If the provider offers only
a finished event, select it and use `"once": true`. After creating either
trigger, read the run once in case it already finished.

An admin can create a broader subscription with
`register_provider_event_subscription` (oRPC `providerEvents.register`). It
needs `integrations:manage`.

```json
{
	"adapter": "mcp_events",
	"providerId": "PROVIDER_ID",
	"connectionInstanceId": "CONNECTION_INSTANCE_UUID",
	"tediId": "TEDI_UUID",
	"skillId": "SKILL_UUID",
	"skillRevision": 1,
	"deliveryMode": "push",
	"mcpEvents": {
		"appId": "APP_UUID",
		"eventName": "vendor.alert.example",
		"arguments": {},
		"maxWakesPerHour": 12
	}
}
```

- **App and credential.** `appId` must be an app your organization owns.
  Tedix calls that app's own upstream MCP endpoint with the named organization
  connection. One of the app's enabled tools must already use
  `providerId` as its connection auth. Tedix never accepts an endpoint URL or
  credential from the subscription itself.
- **Admission.** Registration calls `events/list` with that credential. The
  event must exist and must offer the delivery mode you chose.
- **Delivery.** In `push` mode, Tedix calls `events/subscribe` with its own
  webhook and a `whsec_` secret. It verifies each Standard Webhooks signature
  within a five-minute timestamp window and renews the subscription before
  `refreshBefore`. In `poll` mode, the maintenance tick calls `events/poll`
  every two minutes from a stored cursor. The cursor moves forward only after
  the events are queued.
- **Safety.** Duplicate event IDs are dropped. Each subscription may wake the
  skill at most `maxWakesPerHour` times in a rolling hour (default 12, maximum
  120). Events over that budget are recorded as discarded, and `lastError`
  says so.
- **Untrusted content.** The skill run receives
  `params.providerEvent.event`. Its `trust` is `"untrusted"`. The upstream
  data is a bounded JSON string inside an `<untrusted_event_data>` fence. An
  event never grants authority, so the skill or the turn it starts must check
  current state with its own tools before acting.

Use `get_provider_event_subscription` to check health, and
`disable_provider_event_subscription` to stop and unsubscribe.

## Observe the engine

The `tedix workflow` command is deliberately read-only. Its name is the
internal engine name, not a separate product component:

```bash
tedix -w acme workflow list
tedix -w acme workflow health
tedix -w acme workflow runs
tedix -w acme workflow status WORKFLOW_ID
```

Definitions include static Tedix platform automations and dynamic executable
skills available to the organization. A definition with no run history is
unobserved, not failed. For a dynamic skill run, use `skill status` or `skill
inspect` for the run's current status and detailed evidence.

## CLI, MCP gateway, and Tedix OS

All three surfaces use the same organization gateway, authorization, and
records:

| Surface                 | Best use                                                                                          | Important boundary                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| CLI                     | Human- and script-friendly authoring, watching, compact output, and exit codes                    | Thin commands call canonical gateway tools; they do not create a second capability model.                              |
| MCP gateway / Code Mode | Agent-native discovery, exact schemas, direct composition, and typed calls                        | Use `discover.search()` and the returned namespaced callable; broad discovery and large returns waste context.         |
| Tedix OS                | Visual skill authoring, workspace references, approvals, run inspection, artifacts, and promotion | Apps and Templates are views and composition aids; Tedix remains authoritative for skills, runs, policy, and evidence. |

The canonical MCP families are `flow.*` for one-off convenience,
`skills.*` for persistent skill lifecycle and dynamic-run inspection, and
`workflows.*` for read-only engine observability. Identity-specific tedi
callables are equivalent execution owners, not a second automation system.

Continue with [Getting started](./getting-started.md), [Install the Tedix CLI](./cli.md), or [Core concepts](./concepts.md).
