---
sidebar:
  order: 96
title: "Build a workspace app"
topic: "Getting started"
resource_type: guide
description: "How an agent declares, installs, configures and operates a first-party Tedix OS workspace app, with the Card review app as a worked example."
summary: "App manifest entry and config, reading and writing outputs, install from chat or MCP, traps"
read_when:
  - Installing or configuring a workspace app such as Card review
  - Reviewing factory cards from chat or MCP instead of the app screen
  - Letting a browser agent operate an open app through WebMCP
  - Adding a new built-in OS app
visibility: public
---

# Build a workspace app

A workspace app (called a gadget in code and in API names) is a versioned
record in one Workspace. Its manifest says what the app is; its revisions are
append-only. There are three kinds of app, chosen by the manifest `entry`:

| `entry`                         | What renders                                                                           |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `tedix:app/<id>`                | A built-in OS app (including `tedix:app/catalog`), rendered with no iframe             |
| `tedix:runtime/v1`              | An app with its own `.js`, `.ts` or `.tsx` code in the OS sandbox, see below           |
| `ui://widgets/mcp-app/<slug>/…` | An MCP App widget, rendered in the sandboxed widget host                               |
| a skill slug (or `skillSlug`)   | A skill run from the app's **Runs** view, with the same access checks as any skill run |

A built-in app keeps every tenant choice in the manifest `config`, never in
code. The OS validates `config` against the app's schema when a revision is
written, so a wrong setting fails the write with the exact path that is wrong.

## Choose the right app mode

Before writing app code, pick the simplest mode that fits what the person needs
to see or do:

| What you are building                                                  | Mode to use                                                           | How it renders and loads                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read-only dashboards, key figures, charts, and filtered sheet views    | `tedix:app/catalog` (Declarative Kumo surface, recommended default)   | Renders native Tedix OS Kumo components directly with no iframe and no server startup wait. Includes **Export TSX** (`exportCatalogSurfaceToTsx`) when custom client code is needed later.                                                                      |
| Interactive apps with shared state, custom workflows, or write actions | `tedix:runtime/v1` with `.tsx` + `@tedix/gadget-ui` + `server.ts`     | Read Workspace Sheets directly in the browser with `tedix.call("outputs.read", { slot })` for instant first paint, and run `tedix.call("app.call", ...)` asynchronously in parallel for KV state or writes that go through the app's permissions and approvals. |
| Lightweight zero-compile vanilla scripts                               | `tedix:runtime/v1` with `client.js` + `import { ui } from "tedix:ui"` | Runs plain ES modules in the sandbox with no JSX step; read sheets directly in the browser with `outputs.read` rather than waiting on a server method.                                                                                                          |

Office (`tedix:app/office`) and Agents (`tedix:app/agents`) are built-in apps.
Both require `config: {"version": 1}`. Office shows the viewer's live activity,
reply outcomes, leaderboard and notebook. Agents accepts optional `projectId`,
`states` (`needs_you`, `error`, `done`, `working`, `idle`, `ended`) and
`harnesses` (`codex`, `claude-code`, `tedi`, `skill`). Its screen filters narrow these
settings; counts and delegation totals use the same filtered sessions.
The organization and viewer access checks remain authoritative; app filters
never grant access. Install and opt these apps into the Activity’s Apps list to make them visible.

## Add a starter app from the gallery

In a workspace, choose **+ New → App** to open the app gallery. It lists the
starter apps your organization can add: its own published templates and the
shared ones, when a template holds exactly one ordinary app whose only outside
needs are workspace sheets or one linked Work area. A template that brings skills, connections or
several apps still sets up a whole workspace from **Templates**.

Each sheet app's card shows the app drawn on sample rows under its own column headers, so
you can see its layout before adding it. The preview never reads your sheets.
A card also names each sheet the app reads. When a sheet in the workspace
already has the app's columns, that sheet is chosen for you. Otherwise the app
gets a **New sheet with sample rows**: replace those rows with your own and the
app follows. You can also pick another sheet before adding. **Add** creates the
app and opens it on the chosen sheets' current rows.

For an app that reads Work, select an area already linked as a workspace
resource. A single linked area is selected for you. The card does not read
Work in preview; **Add** opens the app on that area's current Work.

For a starter with its own code to get a filled preview and a suggested sheet,
list the column headers it reads under `config.settings.columns` in its
manifest, as the starters in `plugins/tedix/skills/tedix-build-app/assets/` do.
A declarative app (`tedix:app/catalog`) needs nothing extra: its queries and
tables already name their columns.

## Install and configure an app

From chat or MCP, use the OS app tools in the organization's namespace
(discover the exact callable first):

1. `create_os_gadget` with `workspaceId`, `name` and an optional
   `description`. This creates the record only. The name is the app's
   title in the workspace, so make it say what the app is ("Card review").
2. `revise_os_gadget` with `workspaceId`, `gadgetId` and the `manifest`
   (`entry`, `config` and a one-line `description`). Pass
   `expectedRevision` (0 for a new app). Each change of settings is a new
   revision; nothing is edited in place.
3. Read it back with `get_os_gadget` and give the user the app link:
   `https://<org>.tedix.dev/workspace/<workspaceId>?workpiece=gadget:<gadgetId>`.
   Add `&pane=workpiece` to open it full screen on a phone.

In the OS, the same settings are editable under the app's **Code** view
(`manifest.json`). The Code view also lists `README.md`, generated from the
current manifest: what the app shows, how people use it, its connections,
where its code lives (built in, a widget view, or a skill) and the manifest
`notes`. Runtime apps may instead carry their own `README.md` in the revision's
files. Write `description` and `notes` so that the generated README reads well.

The app's **Connections** tab starts with **Used by this app**: one row per
`resourceGrants` slot, with the attached resource's name, "Referenced in code
as `<slot>`", the allowed operations and whether its account is connected.
**Connect** opens the workspace's connected apps. A slot is filled when the
app is installed from its blueprint.

To reuse a workspace, choose **Workspace actions → Save as template** and
name the draft. Agents use `save_workspace_as_blueprint` with `workspaceId`
and `name` (API: `osWorkspaces.blueprints.saveWorkspace`). This captures active
apps at their committed revisions, including runtime source files, manifests,
resource-slot shapes and the workspace's pinned blueprint requirements. A
sheet an app reads is saved with its current columns, so each installation
starts with the same header, even in another organization. Its rows stay
behind unless you list the sheet's slot in `seedSheetSlots`, for example a
Setup sheet of public starter values. A sheet built from connected or private
sources cannot be seeded. It excludes app storage, other documents and chats.
Publish the draft in **Templates**
when it is ready; each installation creates fresh apps with independent storage
and asks for new resource selections. Uncommitted drafts are not captured.

Each read an app makes through a connection slot adds a **Connection read**
receipt to the app's **Runs** tab: the resource, the account (organization or
the reader's own), the reader, what the access check found, and **Contains
restricted data** when the result may include something the reader could not
open in the provider themselves. Receipts never store the data read.

Organization accounts have a **Check each person's access** setting under
**Connections**. It is on by default for document stores (Notion, and
apps catalogued as productivity or storage) and off for service accounts such
as billing or analytics; an org admin can turn it on or off per account.
When it is on, Tedix checks the reader's own linked account for that provider
before the read. A reader with no linked account is asked to link one.
Notion is checked against the exact page. Until 2 November 2026 the check is audit-only: reads
are served and the receipt records "would be refused". After that a failed
check refuses the read.

The app's **Share** dialog shows **People with access** (the workspace owner
and, for an organization workspace, everyone in the organization) above its
share links. Admins get a link to invite people to the organization.

For a live dashboard of Work, install your organization's **Work dashboard**
blueprint. It is a runtime app (`entry: "tedix:runtime/v1"`) whose files come
from `packages/api-contract/src/blueprints/dashboard/files.json`; every copy
keeps those files and sets one `scope` in `config.settings`:
`{"workView": "dashboard", "scope": {"kind": "organization"}}` for all Work,
or `kind` `project` with `projectId`, `epic` with `projectId` and `epicId`, or
`goal` with `objectiveId`. It shows open epics against their target dates,
Work running now with who runs it, the model and minutes, stuck Work with the
reason and how long, Work that landed but is not yet checked, and estimated
against actual minutes. Its **Needs you** section is the Decisions deck for
the same project, so a person can answer there. Install one copy per area.

For one read-only consent button covering several personal accounts, use
`entry: "tedix:app/personal-read-consent"`. Its `config` contains `version: 1`,
the scheduled skill's `skillId`, its Workspace `resourceId`, a `workerName`,
and `providers: [{id, name}]` (for example, `google-gmail` / `Gmail` and
`google-calendar` / `Calendar`). The person must click the button while signed
in as the Workspace owner. Each provider is checked against the skill's
declared, reviewed read tools; an unconnected account links to Settings →
Connections. Partial consent remains visible and can be retried. Revoke each
account's access in Resources. Installing the app grants no access.

Every active app appears in **Files → Apps** under its stored name and opens
in its workspace. Only apps in workspaces the viewer can access appear.
Archive the app to remove it from the list.

`tedix:app/outbound-review` lists outbound Work drafts with status and search
filters and the existing review, feedback and human approval/send controls.
Its `config` is `{"version": 1, "limit": 50}` with optional `projectId` and
`initialStatus` (for example `waiting_on_you`). Omitting `projectId` shows the
viewer's organization-wide list. Configuration never grants permission to
send; the existing API checks and version fences still apply.

## How apps appear in a workspace

Apps are what people open a workspace for, so the OS puts them first:

- **Resources** lists apps at the top under **Apps**, one card per app,
  side by side when there are several. **Skills and schedules** follows, then
  sheets and documents under **Files**. Nothing in a workspace is labelled
  "Automations".
- Each card shows a small preview of the app, its name, its purpose and a
  status line, with an **Open app** button. Card review previews the next
  open card. Other apps can show a saved screenshot from their manifest's
  `preview: {image, alt}`. Use a PNG, JPEG or WebP data URL of at most 100,000
  characters and describe the picture in `alt`. Review the screenshot with
  each app revision; it is visible to everyone who can read the app, so omit
  private viewer-specific information. The overview never runs the app to
  generate a preview. Apps without a preview use a compact card.
- A workspace link with no workpiece or pane opens the Overview, unless an
  app sets `navigation.workspaceDefault: true`; then that app opens in the
  Editor. An app whose `entry` is one of the workspace's outputs opens that
  output's editor instead. A link that names a workpiece or pane always
  wins.

The card's purpose line comes from, in order: the manifest `description`
(at most 160 characters, versioned with the app), the app record's
`description`, then a line derived from the settings (for Card review,
"Decide on today's Inbox and Social cards" from the source labels). Write
it as what a person does in the app:

```json
{
	"entry": "tedix:app/card-review",
	"description": "Decide on today's Inbox and Social cards",
	"capabilities": [],
	"config": { "version": 1, "sources": [] }
}
```

The status line is computed by the OS from live data; the manifest does
not set it. Card review counts the open cards across its sources ("29
cards waiting"), without subtracting a viewer's snoozes. Other apps show
their kind: "Built-in app", "Interactive app" or "Runs a skill".

**Skills and schedules** lists the skills that run the workspace, such as
the factory that writes an app's cards. Each row shows the skill's name and
purpose, when it runs in the viewer's own clock ("Every day at 8:17, 13:17
and 18:17", "Paused", or "Runs when asked" for a skill with no schedule),
the tedi that runs it and whether it runs an automation, the last run ("Last
run 13:17: made 4 cards" or "Last run failed: <reason>"), the next run, a
**See runs** link and **Unlink**. A skill is listed when the workspace has
a resource with `providerId` `tedix`, `resourceType` `skill` and the skill
ID as `providerResourceId`. A link never changes the skill or its schedule.

Links are made in four ways, all idempotent:

- **Link skill** in the section: suggested skills first, linked in one
  step, then any organization skill by search.
- `link_os_workspace_skill` (`workspaceId`, `skillId`) and
  `unlink_os_workspace_skill`, for example from a workspace conversation.
- `record_skills` with `workspaceId` links the new skill. Without one, a
  skill recorded, or given a schedule, in a workspace conversation is
  linked to that workspace by the platform. `create_factory` with a
  Workspace links its lane skill.
- `link_os_workspace_factory_skills` (`workspaceId`, `dryRun`, default
  `true`) finds the lane skill of every factory project bound to the
  workspace (`metadata.factory.workspaceId`) or linked to it as a Work
  project, and every skill whose runs wrote the workspace's Outputs, and
  links the ones not linked yet. Repeating it reports `already_linked`.

Linking a skill also links the tedi that runs it (`tedix`/`tedi`) and each
app whose tools it declares (`tedix`/`connection`, by app slug).
**Tedis and connections** lists them below the skills, each with
**Unlink**; unlinking removes only the reference. Its `name` is the row title.
Optional metadata: `purpose` (one line) and `runsAt`
(`{"timeZone": "Europe/Berlin", "times": ["08:17"]}`) for a skill whose UTC
cron fires at both daylight-saving hours and skips the one that is not its
local time. Runs whose result `status` is `off_slot` are not shown; a
result's `cards` count or one-line `summary` becomes the last-run text. The
section is hidden when a workspace has no scheduled skill, and these links
are not listed under **Connected sources**.

When a scheduled skill reads its owner's own account, the row also shows,
to the workspace's owner only, **Let this read my Gmail (read-only)**. One
click picks the owner's connected Gmail account (or links to Settings →
Connections when there is none), attaches it to the workspace and lets the
skill's worker search that mailbox, read-only, until the owner clicks
**Stop** on "Reads your Gmail (read-only) · Stop". The skill says what it
needs in its own manifest: a provider tool such as `google_gmail:
[search_threads]` whose installed tool uses a personal connection and is a
reviewed tool of the account. Editing the skill keeps the grant.

Attaching your own account to a workspace is the permission. Its row under
**Attached resources** has one choice, **What this workspace's skills may do
with it**: **No access**, **Read**, or **Read + organise (archive, label,
unsubscribe; never sends or deletes)**. Only the account's owner can change
it (`osWorkspaces.schedules.setPersonalAccess`). The choice covers every
skill the workspace runs that declares tools for that account, each with
exactly its declared tools of that level; the schedule row then says "Reads
your Gmail (read-only)" or "Reads and organises your Gmail (never sends or
deletes)". For Gmail, read is `search_threads`, `get_thread`,
`get_message` and `list_labels`; organise adds `label_thread`,
`unlabel_thread` (archive and mark read), `create_label` and `create_draft`.
No level reaches a send, trash, spam or delete tool, and every delegated call
that would add the Trash or Spam label is refused. A private
workspace can be given to a member: its owner, or an organization admin for
an org workspace, updates it with `visibility: "private"` and that member's
`ownerUserId`. Afterwards only that member sees it, and a scheduled skill
linked to it can read and write its outputs only while a run is going.

## Card review

`tedix:app/card-review` shows a factory's card sheets one card at a time:
who and where, what happened and what Tedix suggests, any draft, and the
buttons **Useful**, **Not useful**, **Do it**, **Snooze** and **Skip**. Rule
ids stay behind **Details**. Swipe right or left on a phone; on a keyboard
use U, N, D, S, K, the number keys for reason chips and Z to undo.
**Previous** and **Next**, or ← and →, show another waiting card and its
position, such as "3 of 21", without recording a verdict or a skip.

Write each card in plain words, at most two short lines: who, what happened
and what Tedix suggests ("Mia asked if Tuesday works. Tedix suggests a short
yes."). Rule ids may follow in the why cell, for example `(R4)`; the card
hides them.

Verdicts go into the card sheet's own cells: the useful column gets `yes` or
`no`, the reason column gets the chips and note as `Chip, Chip: note`, and
the done column gets `yes` from **Do it** (`no` from **Not useful**). A
factory that already reads those cells keeps working unchanged. Snooze is
per viewer and writes nothing.

To offer **Re-score these cards**, add `replay` to a source's settings:

```json
{
	"skillId": "<scoring-skill-id>",
	"tediId": "<owner-tedi-uuid>",
	"columns": { "url": "Source", "title": "Title", "text": "Text" }
}
```

Open **Waiting → Inspect all cards → Re-score cards…**, choose a sheet,
and select up to 200 cards, including decided cards. **Select all cards in
this sheet** selects the loaded cards from that sheet. The console reads
the sheet again and starts the configured skill's active workflow with
`{mode: "replay", items: [{url, title, text}]}`. The URL column must contain
the same source link the card shows. **View run** opens its progress and
result; starting a run does not mean scoring has finished.

The console does not change verdicts, feedback or scores itself. Configure
only a replay workflow that updates existing cards by URL, changes their
scores and validation status, and preserves decisions and feedback. Check
that behavior in the workflow's tests before enabling this action. Running
it requires the same permission as **Run now** on a skill.

**Do it** is named after the card's action cell, a short concrete label of
at most 40 characters such as "Draft a reply to Mia" or "Add to calendar".
A card with an empty action cell has no **Do it** button. A sheet without
the action column, or a longer action sentence, uses `doItLabel` (default
"Do it", or "Copy draft and open" for `copy_and_open`).

**Do it** never sends mail, posts, trashes or deletes. `approve` marks the
done column; the factory or the person carries the action out.
`copy_and_open` copies the draft, opens the source link and marks the done
column.

`run_skill` carries the action out at once. The button shows "Doing it: …"
while a run of `run.skillId` works on that card
(`osWorkspaces.schedules.runNow`), then the outcome: **Done ✓**, **Draft
ready**, **Filed as Work** with a link to the item, or **Failed:** and the
reason. The run writes the outcome into the result column (default
`Result`, added to a sheet that lacks it) and, when it worked, `yes` into
the useful and done columns, so the card leaves the queue. A failed card
stays with "Last try: Failed: …". The skill must be linked to the source
workspace under **Skills and schedules**.

`run.actions` maps a card to a kind; the first entry whose `match` text is in
the card's type cell, then its action cell, wins, and anything else is
`work`:

| Kind          | What the run does                                                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `archive`     | Removes the Inbox label from the card's threads                                                                                                                                              |
| `mark_read`   | Removes the Unread label                                                                                                                                                                     |
| `label`       | Adds the label named in the action ("Label as Receipts"), creating it if needed                                                                                                              |
| `unsubscribe` | Uses the sender's one-click unsubscribe when the mail offers it, then archives                                                                                                               |
| `reply_draft` | Saves the card's draft as a reply draft in the same thread; it is never sent                                                                                                                 |
| `bundle`      | Runs each tidy-up a housekeeping card lists ("3 tidy-ups: Unsubscribe (Weekly News); Label as Receipts (Shop)") on its own thread, mapped by these same rules; the rest become one Work Item |
| `work`        | Files a Tedix Work Item in `run.workProjectId` with the card's context and links                                                                                                             |

Every kind except `work` changes the owner's mailbox, so it needs **Read +
organise** on their account. Without it nothing runs and the card shows
**Allow organising first** with the owner's own button, **Let this organise
my Gmail (archive, label, unsubscribe; never sends or deletes)**. A Work
item names the source's tedi as steward, so that tedi or a local Claude or
Codex agent picks it up.

Rules-sheet rows with status `proposed` appear above the cards under
**Suggested change**, with **Yes, change it** and **No, keep as is**, which
set the status to `accepted` or `rejected`. Write the rule as one plain
sentence starting "Stop showing…" or "Also show…", then "Why: …", under 35
words in all. The rule id stays behind **Details**.

### Example config

```json
{
	"entry": "tedix:app/card-review",
	"description": "Decide on today's Inbox and Social cards",
	"capabilities": [],
	"config": {
		"version": 1,
		"sources": [
			{
				"label": "Inbox",
				"workspaceId": "11111111-1111-4111-8111-111111111111",
				"cardSheetPrefix": "Inbox cards ",
				"maxRuns": 3,
				"columns": {
					"number": "#",
					"type": "Card type",
					"source": "Thread",
					"action": "Proposed action",
					"why": "Why",
					"draft": "Draft",
					"useful": "Useful?",
					"reason": "Reason",
					"done": "Approve action?"
				},
				"doIt": "run_skill",
				"run": {
					"skillId": "inbox-actions",
					"workProjectId": "33333333-3333-4333-8333-333333333333",
					"actions": [
						{ "kind": "bundle", "match": ["housekeeping", "tidy up"] },
						{ "kind": "unsubscribe", "match": ["unsubscribe"] },
						{ "kind": "label", "match": ["label"] },
						{
							"kind": "reply_draft",
							"match": ["reply draft", "draft a reply"]
						},
						{ "kind": "archive", "match": ["archive"] },
						{ "kind": "mark_read", "match": ["mark read", "mark as read"] }
					]
				},
				"rules": {
					"sheetTitle": "Rules",
					"idColumn": "Rule id",
					"textColumn": "Rule",
					"statusColumn": "Status"
				},
				"feedbackSheetTitle": "Feedback log",
				"reasonChips": {
					"useful": ["Good catch", "Saves time"],
					"notUseful": ["Wrong person", "Not timely", "Keep this mail"]
				}
			},
			{
				"label": "Social",
				"workspaceId": "22222222-2222-4222-8222-222222222222",
				"cardSheetPrefix": "Social cards ",
				"columns": {
					"number": "#",
					"type": "Type",
					"source": "Source",
					"who": "Who",
					"why": "Why",
					"action": "Action",
					"draft": "Draft",
					"useful": "Useful?",
					"reason": "Reason",
					"done": "Did it?"
				},
				"doIt": "copy_and_open",
				"channels": [
					{ "label": "LinkedIn", "match": ["linkedin.com", "linkedin"] },
					{ "label": "X", "match": ["x.com", "twitter.com"] }
				]
			}
		]
	}
}
```

Column names match sheet headers case-insensitively, exactly or as the start
of a header, so `Thread` finds `Thread (sender · subject · Gmail link)`. One
app may read several Workspaces; the viewer must be able to open each one.

### Review cards from chat or MCP

The app holds no data of its own, so an agent reviews with the output tools:

- "Show my next card": `list_os_outputs` for the source Workspace, take the
  newest sheet whose title starts with `cardSheetPrefix`, then
  `get_os_output` and pick the first row whose useful, reason and done cells
  are all empty.
- "Mark it useful: great angle": `set_os_sheet_range` on that sheet with the
  row index as `startRow`, the useful column's index as `startColumn`, and
  `cells: [["yes", "Great angle"]]` when the reason column follows it. Pass
  the revision you read as `expectedRevision`; on a conflict, read again.
- "Carry out this card's action and show the result": read the app's
  current source config and card row first. For `run_skill`, discover the
  callable for `osWorkspaces.schedules.runNow` and pass its Workspace,
  `run.skillId`, card params described in the [factory guide](./factory-agent-guide.md),
  the mapped kind, and a fresh UUID `idempotencyKey`. Set `needs: "organise"`
  for mailbox actions. Reuse that key only to retry the same request. A
  `needs_access` result means nothing ran: point the owner to **Attached
  resources → Read + organise**. Chat cannot grant another person's account.
  Follow the run and read the result cell and provider record before
  reporting success. For `approve` or `copy_and_open`, explain that the
  decision or draft was recorded rather than claiming execution.
- "Do the housekeeping card": use the same run with `kind: "bundle"` and
  the source's `run.actions`. Check each listed tidy-up's result and the
  linked Work for anything the skill could not map. Do not turn the bundle
  into a request for the person to clean up agent Work.

Every app build must update its agent guide with these chat operations,
required access and result checks. Test the chat path alongside the app's
buttons; a WebMCP tool is available only while its app is open.

## Decisions

While the app is open, `get_decision_deck_card` reads the displayed card,
options, answer field, consequences, reasoning, cited lessons, readiness and
the upcoming card ids. The other tools act on the card on screen through its
own controls, so the person watches each change:

| Tool                           | What it does                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `set_decision_deck_card`       | Shows a card the person named                                                    |
| `set_decision_card_answer`     | Fills the answer or draft; nothing is saved                                      |
| `set_decision_card_option`     | Selects an option for the person to review; nothing is saved                     |
| `set_decision_card_later`      | Puts the card aside, like **Later**                                              |
| `set_decision_card_not_useful` | Marks the card not useful with a reason; Decisions shows **Undo**                |
| `respond_decision_card`        | Submits the selected option; needs `confirmedByUser: true` and keeps the dialogs |

Every action names the card id and fails for any card other than the one on
screen. `respond_decision_card` submits only an option already selected with
`set_decision_card_option`, and only when the person explicitly asked in chat
to submit it. Cards that ask for confirmation still open the dialog for the
person.

The OS quick chat can use the same tools for the person, with a directly
chosen tedi. When Decisions is on screen the chat's status reads
**Can act on this page**; elsewhere it reads **Can see this page**. The chat
sends the tool descriptions with each turn, and the model's calls come back
to the page, which runs them: the server never does. Each action shows a
short line in the chat, with **Undo** for a filled answer or a selected
option. Before `respond_decision_card` runs, the chat shows **Submit** and
**Don't submit**, and nothing is submitted until the person taps **Submit**.

`tedix:app/decision-deck` uses the same workspace renderer. Its manifest
settings are `version: 1`, optional `projectId`, `limit` (default 50),
`unchangedThreshold` (5), `dailyAttentionBudget` (10) and `auditSampleRate`
(0.1). `defaultLowStakesToDelegate` (true) makes **Decide for me** the primary
response for reversible taste choices with no protected effects. Optional
`examples` hold up to twelve fictional decision envelopes
for the separate **Try examples** preview. Practice choices stay in the
preview and never train the person's profile or approve real work.

Decisions reads the viewer's existing Interaction inbox and approvals.
Existing outbound cards retain their reviewed-version and consent checks.
Architecture and strategy requests can supply `metadata.decisionDeck`:
proposal, why now, recommendation, reversibility, protected effects, blast
radius, confidence, cost of waiting, reasoning, cited lessons and 2–4
options with consequences and costs. The versioned schema is
`packages/api-contract/src/schemas/os-decision-deck.ts`.

An option can carry a typed `effect`: `accept_work`, `complete_work`,
`record_adr`, `record_review`, `file_request`, `publish_docs` or
`publish_support`. These reuse the original product's permissions. A card
can show the exact draft in `preview.body`; a Support draft pins the ticket
version, a document review pins its revision, and a filing correction pins
its previous destination. The server saves an action claim before starting.
An unconfirmed result leaves the request open and blocks another execution;
check the saved receipt and target before preparing a new decision.

New Support drafts create Outbound cards for the configured human admin.
Automatic filing leaves uncertain project matches unfiled and groups them
into at most one daily digest per user. The `decision-filing-reviews` setting
in the organization's user-config namespace turns the digest on or off. It is
on by default; set `enabled` to `false` to turn it off.
Choosing **No, refile it** returns the request to Unfiled and records the
correction for the existing learning process. Decisions retain the proposal,
project, timing, waiting cost and outcome with the person's feedback;
explicit feedback can teach immediately, while an isolated approval remains
an observation rather than a general rule.

Open Decisions to finish a short batch of decisions, then get back to your day.
Set `navigation.work` to `"deck"` on the installed Decisions app and to `"feed"`
on the Activity app. Work opens Activity on phone and desktop; **Decide** opens
Decisions. Both use the generic workspace app renderer and the
viewer's existing access.

The batch has a fixed list: new arrivals wait for the next batch instead
of extending it. `batchTimesUtc` defaults to `["09:00", "16:00"]`; the
completion message displays the next time in the viewer's timezone.
`dailyAttentionBudget` caps each person's remaining batch. Set
`gamification: false` to hide the streak and daily goal; `dailyGoal`
defaults to 7. The current browser tab remembers deferred cards for that
batch. These attention controls do not replace server permissions.

Swipe or use the visible buttons. **Previous** and **Next** sit beside the
position, such as "3 of 21" (under the card on a phone), and move between
cards without recording an answer, a skip or a rating. Desktop shortcuts are
N for Not this, Y or Enter for Approve, E for Change, L for Later, D for
Decide for me, Right or J and Left or K for the next and previous card, and
? for the shortcut list, when that action is available. Typing in a field
never triggers these shortcuts. Y always means Approve, even when Decide for
me is the primary button. Consequential choices retain their confirmation.

Each card names what it asks of you: **Send**, **Decide**, **Approve draft**,
**Answer** or **Consent**, with its deadline. Overdue cards come first, longest
overdue at the top. The Kind filter selects one of these, or **Drafted, not
sent** for ready message drafts older than the Decisions' `staleDraftHours`
(default 24). Every card face says why now and, when its source states them,
what waiting costs and what yes costs. A face that drops one is rewritten once
from the source facts; otherwise no summary face is saved for it.

The card keeps one action row. **Later**, **Why this** and **Not useful** sit
in it in the same quiet style; **Not useful** asks for a short reason, such as
already decided, duplicate or "agent could do this", removes the card and
teaches Decisions; **Undo** puts it back. A tedi's runtime
approval also offers **Always allow this**: after a confirmation it allows that
action type for every tedi in the organization, and you can turn the rule off
in Approvals.

On a phone Decisions keeps its size when the keyboard opens, and Activity and
Decisions bar stays at the bottom of the screen. On a short screen Decisions takes
its natural height and the page scrolls, so the card's actions stay visible.

Readiness counts distinct recorded human decisions for this person and
class. In the person's organization-scoped reply policy,
`classPolicies.<class>.autoApprove` enables earned delivery for reversible
classes without protected effects or strategy decisions. The class's
`unchangedThreshold` defaults to 5 and `auditSampleRate` to 0.1. A rejection
or correction resets the count. Audit samples return to review. Existing
`autoSend` permission, session limits and independent delivery checks still
apply; the immutable reply draft remains the receipt. This does not enable
automatic approval of money, messages, production or consent.

The Decisions' `classPolicies` settings control its readiness display; changing
that display alone cannot enable delivery. The weekly learning digest in
Office and decision history links back to the choices. Agents and Office
show time to decide, Decide-for-me rate, cards today, return visits today and
correction rate from recent personal activity. Loaded history is bounded
and is labeled as such. Cost of waiting comes from the decision's source;
expiry uses the request's deadline, or its decision envelope's `expiresAt`.
The live "nobody is carrying this" signal requires a current Work read:
no accountable owner and no holding Attempt. A failed, pending or older
read does not imply missing ownership. This is separate from whether a
person is online.

From chat, discover the Interaction inbox/detail tools and read the exact
request and version. Explain the offered responses and consequences; do
not answer or approve a human's card. A saved response proves the choice
was recorded. Follow the originating Work and provider receipt to check
execution. History is read-only in Decisions. **Why this?** shows reasoning
and cited lessons; the account profile remains the style-profile surface.

## Expose WebMCP tools

A built-in app registers its own WebMCP tools while it is open, so a browser
agent in the person's Tedix OS tab can work the app with them. The person
watches each action: the card changes, the chips light up and the count moves,
because every tool calls the same state and callbacks as the app's buttons.
The tools disappear when the person closes the app or opens another
workpiece.

Card review registers these tools:

| Tool                        | What it does                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `card_review_next_card`     | Reads the open card (source, type, who, why with its rules, action, draft, link, sheet and row), the Do it label, cards left, filter and reason chips |
| `card_review_set_verdict`   | Marks the open card `useful` or `not_useful`, with optional reason chips and text                                                                     |
| `card_review_do_it`         | Presses **Do it**; for `run_skill` it waits and returns the outcome as `result`. It never sends or deletes, and fails when the card has no action     |
| `revise_review_card_draft`  | Asks the factory to rewrite the open card's draft in the person's words, like **Ask for changes**; each round is a new version, no verdict is written |
| `card_review_snooze`        | Snoozes the open card until tomorrow for this viewer                                                                                                  |
| `card_review_skip`          | Moves the open card to the end of the queue                                                                                                           |
| `card_review_undo`          | Undoes the last action, like the **Undo** button                                                                                                      |
| `card_review_filter`        | Shows `all` cards or one channel (for example `linkedin` or `x`)                                                                                      |
| `card_review_pending_rules` | Lists the suggested rule changes                                                                                                                      |
| `card_review_decide_rule`   | Accepts or rejects one suggested rule change                                                                                                          |

The verdict, **Do it** and skip/snooze tools take the `cardKey` that
`card_review_next_card` returned and fail if a different card is open, so an
agent never writes onto a card the person has just moved past.

To give a new app tools:

1. Put the tool set in `apps/os/src/components/<app>-webmcp-tools.ts` as a
   pure builder that takes a `current()` getter for the app's live state and
   callbacks. Name every tool `<app_id>_<verb>…` in snake_case, give it a
   plain description and an input schema, and set `readOnlyHint` on reads,
   `untrustedContentHint` on reads that return tenant content, and
   `consequentialHint` on writes that are significant or hard to undo, so
   the browser confirms every call.
2. In the app component, pass that state and the same callbacks the buttons
   use to `useAppWebMcpTools("<app-id>", controller, build, deps)`
   (`apps/os/src/lib/webmcp/use-app-webmcp-tools.ts`). `deps` lists only
   what changes the tool shape, such as a filter enum.
3. Return each callback's outcome so a tool can report a failed write as an
   error; `execute` never throws. The registry turns an error result into the
   rejection the WebMCP spec expects.
4. Test it by rendering the app with a mocked `osApi`, executing each tool
   and checking the screen and the written cells.

`window.__tedixWebMcp.status()` in the page lists the registered tools and
whether the browser offers a WebMCP host.

## Activity

`tedix:app/activity-feed` reads Work changes, settled lane and tedi results,
the viewer's decisions and approvals, and personal corrections. Configure
`version: 1` and `projects: [{id, label}]`. Optional `factorySources` reuse
Card review sources as `{projectId, source}` to read existing factory sheets.
They read the latest configured runs, with their output revision and row as
evidence. Activity never runs a sheet's action.

`pageSize`, `attentionBudget`, `digestBelow`, `quietHours` (start/end hours in
the viewer's timezone), `weights` and `deckUrl` control presentation. Work,
result and inbox readers have independent cursors; personal ranking applies
to loaded records. Low-importance updates form an expandable digest. Pending
decisions and critical events remain visible during quiet hours.

On desktop each row shows **Receipt** and **Comment**; other actions are in
its menu. Long previews wrap rather than being cut off. Keyboard shortcuts act
only while Activity or one of its rows has focus, and open or react only on
the focused row, so typing elsewhere never triggers them.

Reactions record personal learning events. With decision learning enabled,
More like this and Not for me adjust the next ranking from those events;
otherwise they save personal preferences in the existing OS preference store.
Comment records a correction for the existing reflection process. Turn into
Work creates proposed Work with its source link. Activity does not approve
decisions, send messages or change admission. Its WebMCP tools read visible
cards and use the same personal reaction callbacks.

### Learn from decisions

An administrator can enable `decisionLearning` in organization settings with
`configure_decision_learning`. Decisions and Activity then use the same learning score.
A person's choices stay personal; shared signals and approved lessons provide
team context. Deadlines and waiting costs change the score as time passes.
Repeated deferrals and negative reactions reduce a class, source or proposer's
weight; quick responses raise the weight of a project.

Open **Why this?** to see the signals and applicable lessons behind the rank.
After a decision, the learning line says what changed. **Undo learning** records
a correction and recalculates the model; reversing the original action uses
that action's own controls.

`unchangedThreshold` defaults to five; `autoApproveClasses` explicitly selects
eligible reply classes. A rejection resets the counter. `auditSampleRate`
keeps a stable sample for review. Automatic replies still require the existing
reply policy, reversibility checks, delivery checks and session budget. A
learned preference never grants permission to send an email or perform another
protected action. The stored reply receipt names the supporting signals.

`halfLifeDays`, `fastDecisionMs`, `minimumPreferenceExamples`, `shorteningRatio`,
`deadlineWindowHours`, `timezone`, `quietHours` and `weights` tune the model.
`classifyEdits`, `classifierConfidence`, `classifierTimeoutMs` and
`preferenceModel` control bounded edit interpretation. A failed classifier
leaves the measured edit intact. Outbound review, reply drafting and Home
writing read learned preferences before generating text. The Outbound style
profile includes the learned writing preferences.

## An app with its own code

For read-only dashboards, KPIs, charts and searchable sheet tables, start with
`entry: "tedix:app/catalog"` (`plugins/tedix/skills/tedix-build-app/assets/declarative-dashboard/`)
before reaching for custom code. When an app needs shared state, custom client
workflows or write actions, use the plugin's `tedix-build-app` skill for an app
rendered by the generic runtime renderer (`entry: "tedix:runtime/v1"`). Start
from your organization's own app guide and published blueprints when it has
them: language, wording, colours and review steps are the organization's choice
and live in its skills and app settings, not in Tedix. Otherwise copy the
closest generic starter from `plugins/tedix/skills/tedix-build-app/assets/` in
the source repository:

- `operations-directory/` (`client.tsx` + `server.ts`): filterable queue that
  paints sheet rows immediately via `outputs.read` and overlays shared KV
  statuses asynchronously via `app.call`.
- `analytics-dashboard/` (`client.tsx` + `server.ts`): multi-tab dashboard with
  sparklines, combo charts and CSV export when custom client logic outgrows
  `tedix:app/catalog`.
- `sheet-review/` (`client.js` + `server.js`): zero-compile card review starter
  with tabs, shared KV ratings, reload, reset and a README for the next editor.
  It reads the source sheet and stores shared ratings in app-local KV; it does
  not write verdicts back to the sheet or execute card instructions.

A workspace opens on its Overview, which shows its apps, skills, schedules and
files. To open an app instead, set `navigation.workspaceDefault: true` on that
app's manifest. The public workspace link opens that app too, or its first
app when none is marked. A link to a specific file or app still opens it.

Guests open runtime apps without entering a name by default. An app that
records guest input declares `config.recordsGuestInput: true`; Tedix then asks
for a name before showing it. The review starter declares this. Read-only apps
leave it unset. A name is self-reported attribution, not verified identity;
an unnamed guest's calls and writes use the name `Guest`.

### Files and manifest

Set `entry: "tedix:runtime/v1"`. `revise_os_gadget` takes `files` separately
from `manifest`. To read the saved files, look for `get_os_gadget_code` in Code
Mode. It calls `osWorkspaces/gadgets/getCode`. Pass `workspaceId` and
`gadgetId` to read the current revision, or add `revisionId` to read an earlier
one. A server entry (`server.js` or `server.ts`) and a browser entry
(`client.js`, `client.ts` or `client.tsx`) are required. All files together may
be up to 1,800,000 bytes, with no limit on how many. Other names are lowercase,
single-segment `.js`, `.ts`, `.tsx`, `.json` or `.txt`, plus the exact optional
`README.md`. The sandbox provides a zero-network `importmap` for `"react"`,
`"react-dom/client"`, `"@tedix/gadget-ui"`, `"tedix:ui"`, `"tedix:charts"`,
`"tedix:icons"` and `"tedix:delta"`, and resolves relative imports across the
app's client files. Server files can import `"tedix:delta"` too.
For structured dashboards and forms that need no custom code, use
`entry: "tedix:app/catalog"` (or call `tedix.call("catalog.display", surface)`
from `client.js`) to render native Kumo components directly. The README travels
with the revision and is editable in Code view; it counts toward limits and
the code digest but is excluded from Worker Loader modules. Without an authored
README, Code view shows the existing manifest-generated guide.

Before saving, Tedix
parses every `.js` file and dry-loads the exported `App` class in an isolate
without app storage or network access. A syntax error refuses the write with
`file:line:column`; a missing import or invalid `App` export also refuses it.
The constructor and app methods are not run during this check.

For a reviewed edit over MCP, discover these tools in your organization's
namespace:

1. Read the current app and its files, then call `propose_os_app_edit` with
   `workspaceId`, `gadgetId`, `expectedRevisionId` and exact `edits`
   (`path`, `before`, `after`). Each replacement must match once. Add a
   `summary`: one plain sentence saying what people will see differently. It
   becomes the version's note in **Version history**. An agent
   needs an attested session or automation run and app write access; browser
   builders also supply their workspace Home `conversationId`.
2. Open the returned `previewUrl` to review the proposal in **Drafts**, or
   call `preview_os_app_draft` with its `proposalId` to get an isolated app
   session. The proposal's files stay separate from the published revision.
3. Call `accept_os_app_edit` with the app scope, `proposalId`, its reviewed
   `expectedSequence` and a `rationale`. This accepts and merges the draft;
   a changed sequence or app revision requires another review.
4. Use `list_os_app_revisions` to choose an earlier version, then
   `restore_os_app_revision` with its `revisionId` and the current
   `expectedRevisionId`. Restore validates the old files and appends a new
   revision, preserving history. Its note says which version it came from.

The manifest keeps what the app may touch, never the code:

```json
{
	"entry": "tedix:runtime/v1",
	"capabilities": [],
	"resourceGrants": [{ "slot": "cards", "operations": ["outputs.read"] }],
	"config": { "version": 1, "settings": { "slot": "cards" } }
}
```

Bind the slot to an active resource in the same workspace with `providerId`
`tedix`, `resourceType` `output` and the verified Output ID as
`providerResourceId`. Keep sheet selection, column names and other tenant
choices in resource bindings or `config.settings`, never in source code.

### Operations agents can discover

Declare public methods in the manifest's `operations` array so an agent can
use the app without reading its source:

```json
{
	"name": "count",
	"description": "Count cards with a given status",
	"input": {
		"type": "object",
		"properties": { "status": { "type": "string", "enum": ["open", "done"] } },
		"required": ["status"],
		"additionalProperties": false
	},
	"effect": "read",
	"outputSlot": "cards"
}
```

The name is the public `server.js` method. It receives one object, for example
`count({ status })`. Input must be an object JSON Schema supported by the
runtime validator; external references and unsupported schema features are
rejected when saving. Names must be unique; lifecycle methods remain private.
An optional `outputSlot` names a resource grant: a read needs `outputs.read`,
and a write or destructive operation needs `outputs.patch` or `outputs.write`.
Omit the slot for an operation that only uses the app's own storage.

In Code Mode, discover `list_os_app_operations`, `open_os_app` and
`invoke_os_app_operation` in your connection's catalog. List operations with
`workspaceId` and `gadgetId` to get the current revision and declarations.
Open the same app, then invoke with those IDs, the returned `session`, the
operation `name` and its named `input` object. The host validates that input
and passes it as the method's sole argument. Existing apps without declared
operations return an empty list.

Effects (`read`, `write`, `destructive`) are author declarations for planning,
not permission grants or proof of what the code does. Invocation uses the
existing app session, caller access and resource grants; stale sessions fail.
Machine invocation requires `apps:write`. The generic invocation tool keeps
its destructive annotation because a saved app can declare destructive work;
an app's claimed effect cannot lower that tool's access checks. The one thing
`"effect": "read"` changes is the **Runs** tab: a read that only read is not
listed there, see [Keep open screens up to date](#keep-open-screens-up-to-date).

For apps that handle private input, set `config.privateCallData` to `true` in
the manifest. Runs still record the method, caller and status. They omit
arguments, results and detailed errors. The app still needs to enforce access
in its server methods and keep private values out of its logs.

### Browser and server contract

`client.tsx`, `client.ts` or `client.js` renders into `#app` in an isolated
sandbox without network, host DOM or credentials. Relative static imports work
across the app's client files; `server.ts` and `server.js` stay on the server
and never enter the browser bundle.

The app follows the look of Tedix OS. The frame sets these CSS variables on
`:root` and updates them, without a reload, when the person switches between
light and dark, when the organization's colours change, or when they turn on
reduced motion:

| Variable                                               | Use it for                           |
| ------------------------------------------------------ | ------------------------------------ |
| `--tedix-bg`, `--tedix-fg`                             | Page background and text             |
| `--tedix-surface`                                      | Cards and panels                     |
| `--tedix-muted`, `--tedix-muted-fg`                    | Quiet backgrounds and secondary text |
| `--tedix-border`                                       | Lines and outlines                   |
| `--tedix-primary`, `--tedix-on-primary`                | The main action and the text on it   |
| `--tedix-danger`, `--tedix-warning`, `--tedix-success` | Status colours                       |
| `--tedix-font`, `--tedix-font-mono`                    | Font stacks                          |
| `--tedix-radius`                                       | Corner radius                        |

Always give a fallback, for example
`background: var(--tedix-surface, Canvas)`, so the app still reads well where
a variable is missing. The frame also sets `color-scheme`, so browser controls
match. Tedix's own fonts are not loaded inside the frame; the font variable
falls back to the device's system font.

Use the bridge to call the host:

```js
const { workspaceId, gadget, role, settings, grants } =
	await tedix.call("context");
// Start sheet read and server KV hydration in parallel so initial paint
// never waits on server facet startup.
const sheetPromise = tedix.call("outputs.read", { slot: settings.slot });
const statusesPromise =
	role !== "viewer"
		? tedix.call("app.call", { method: "getStatuses", args: [] })
		: Promise.resolve({});
const content = await sheetPromise;
renderRows(content);
void statusesPromise.then((statuses) => overlayStatuses(statuses));
```

`gadget` contains `{id, name, revision}`. `outputs.read` returns the Output
content body directly. Calls resolve values and reject errors with `code` and
`detail`; there is no `{ok, value}` wrapper to unwrap in app code. Read
Workspace Sheets from the browser with `outputs.read` rather than calling a
server method just to read the sheet: the browser bridge reads directly, while
`app.call` wakes the app's server facet and is best kept for shared KV state
and writes that go through the app's permissions and approvals.

A presentation or document does not carry its pictures. Each picture stored
with the file appears in the content as `tedix-asset:<id>`. To show one, call
`await tedix.call("outputs.image", { slot: settings.slot, url })` with that
value; it returns `{ dataUrl }` for display. Do not save the `dataUrl` back.

To hand the workspace agent a task for the person using the app, add
`"agent.ask"` to the manifest's `capabilities` and call `agent.ask` from a
click. The message is sent as that person's own, shows in workspace chat
with "Asked from" and the app's name, and follows their usual access and
approvals. It works only for signed-in people with at least `use` access,
never for share-link visitors or scheduled app code. `agent.status` reports
what the chat in the same page has seen of that turn.

```js
button.addEventListener("click", async () => {
	const { turnId } = await tedix.call("agent.ask", {
		text: "Summarise the open rows of the Opportunities sheet",
		conversation: "new", // or "current"
	});
	// Later: { status: "running" | "waiting" | "done" | "error", text }
	const { status, text } = await tedix.call("agent.status", { turnId });
});
```

Export `class App` from `server.js`. An invocation creates a new instance with
`(ctx, env)` and calls an own public method on `App.prototype`. Use synchronous
`ctx.storage.kv.get/put/delete/list` for durable state, rather than instance
fields or module globals. Storage belongs to the app and is shared by callers;
preview storage is separate. `env.CONFIG` is the full manifest config.

`env.CALLER` is an immutable context for this invocation, derived by the host
from the verified session. It contains `principal: {kind, id}`, `actorUserId`
when an acting user is present, `role`, `organizationId`, `workspaceId`,
`gadgetId` and `preview`. `workspaceAdmin: true` is present when the person
administers the workspace: an organization owner or admin, or the owner of a
private workspace. `role` alone does not say so. For a share-link guest it also contains
`guest: {name, selfReported: true}`; that name is attribution supplied by the
guest, or `Guest` when no name was supplied, never a verified user identity.
It contains no session tokens.
Validate each method's arguments and use `env.CALLER` for ownership and role
checks. Ordinary feedback may write app-local state with `use` access; keep
import, export and recovery behind explicit `build` or `owner` checks. Never
use an actor or role from method arguments. Resource capabilities still enforce
their own grants and live access checks. A trigger whose revision author left
the organization cannot invoke app methods, including app-local writes.

`env.TEDIX` is a capability scoped to the caller, revision and current call:

```js
export class App {
	constructor(ctx, env) {
		this.ctx = ctx;
		this.env = env;
	}
	async source() {
		const { revision } = await this.env.TEDIX.outputsRead(
			this.env.CONFIG.settings.slot,
			{},
		);
		return revision.content;
	}
	rate(id, verdict) {
		if (typeof id !== "string" || !["useful", "not_useful"].includes(verdict))
			throw new Error("Ungültige Bewertung.");
		this.ctx.storage.kv.put(`review:${id}`, verdict);
		return { id, verdict };
	}
}
```

Unlike the browser read, `env.TEDIX.outputsRead(slot, {})` returns
`{output, revision}` with content under `revision.content`. Build callers also
have `outputsPatch`, `outputsWrite(slot, {content, expectedRevision})`,
`connectionsCall` and `skillsRun` where authorized. Discover their current
argument schemas before adding effects.

To work with exact saved versions of files in the app's own workspace, grant
`outputs.versions`. `await this.env.TEDIX.outputVersions(slot, { view: "list" })`
lists the files the caller can read with their current versions, and
`{ view: "resolve", files: [{ outputId, revisionId }] }` looks up named ones.
Both return names and version numbers, never content. When the app stores a
version to open later, use `view: "pin"` with the same `files`. It returns the
versions that were kept, and they stay when older auto-saves are cleaned up,
for as long as the app exists. Store only what it returned. Pinning needs the
`build` or `owner` role and is refused in a preview. It does not change who can
open the file or stop someone from deleting the whole file.

To change part of an Output, grant `outputs.patch` rather than
`outputs.write`. A patch edits in place, so anything the app does not show
(other blocks, slides, rows or columns) stays as it was:

```js
await this.env.TEDIX.outputsPatch(slot, {
	kind: "sheet", // or "document" / "presentation" with `ops`
	startRow: 3,
	startColumn: 5,
	cells: [["yes"]],
	expectedRevision: revision.revision,
});
```

Document and presentation patches take the same `ops` as
`patch_os_document` and `patch_os_slides`; a sheet patch takes the same
rectangle as `set_os_sheet_range`. `expectedRevision` is required: an edit
based on an older read fails with `CONFLICT`, so read again and retry. Keep
`outputs.write`, which replaces the whole body, for apps that own all of the
Output's content. Connection calls support reviewed resource-bound reads;
provider permission and approval rules still apply. No network or ambient
Cloudflare bindings are inherited. Do not retain a capability after its call.

Sheet range conflicts deliberately use the Output revision, not per-cell
versions. Two writers based on the same revision can therefore conflict even
when their rectangles do not overlap. Per-cell detection would let more
disjoint writes land, but it would also require version metadata for every
cell, rules for structural changes and overlapping ranges, and consistent
behavior across editors and tools. That complexity is not justified for the
current bounded sheets. On `CONFLICT`, read the latest revision, check that the
target cells still have the expected values, and retry the range once.

The built-in Doc, Sheet and Slides editors save a different way, and an app
that edits a file while a person has it open can do the same. From the browser,
`await tedix.call("outputs.patch", { slot, baseRevision, patch })` sends only
the parts that changed since the revision the app read: one paragraph, one
slide element, one cell. The slot needs `outputs.patch` or `outputs.write`.
Two saves made from the same revision both land when they changed different
parts. When both changed the same part, the call fails with `revision_conflict`
and nothing is saved. `await tedix.call("outputs.changes", { slot,
sinceRevision })` returns only what changed since a revision, so an open app
catches up without reading the whole file again. Outside the browser the same
save is `patch_os_output`; its description lists the patch operations.

An Output revision can store up to 8 MB (8,000,000 bytes) of UTF-8 JSON content,
with images stored separately. When saving through MCP, the entire request body,
including the JSON-RPC envelope and tool arguments, is limited to 4 MiB
(4,194,304 bytes). Use `os.patch_os_output` to send smaller changes to large
Outputs and keep each request within that limit.

### Keep open screens up to date

When several people have the same app open, each screen can follow what the
others save without asking on a timer. Give the page a function to run when
the app's stored state changes:

```js
async function refresh() {
	const reply = await tedix.call("app.call", {
		method: "changes",
		args: [{ since: version }],
	});
	show(reply);
}
const stop = tedix.onStateChange(refresh);
await refresh(); // the first load is yours to start
```

Tedix runs the function after any call, trigger or agent changes what the app
keeps with `ctx.storage`, including a change made from the same screen. The
notice carries no data, so the function reads what it needs with the viewer's
own access. A few rules keep this cheap:

- An open screen that nobody changes makes no calls.
- One run at a time: changes that arrive during a run lead to one more run
  after it, not one each.
- A tab in the background waits. It runs once when the person comes back.
- It also runs when a dropped connection returns, because a change may have
  been missed.
- Previews and drafts keep their own state, and changes to it are not
  announced. Where the page has no live workspace connection, the function
  runs only when the person returns to the tab.

Do not save anything in the method the function calls. A save is a change, so
every open screen would run again, without end. Await your writes inside the
server method: a change counts when it is stored before the method returns.

Declare that method in the manifest's `operations` with `"effect": "read"`. A
call to a declared read is then left out of the app's **Runs** when it only
read the app's own storage. It is still listed when it stored something, used
`env.TEDIX`, wrote a console line or failed, whatever the manifest says, and
when it starts an `interaction` trigger.

To send only what changed, import `"tedix:delta"` on both sides. The server
records each change as a short list of operations, and the page replays them:

```js
// server.js
import { track } from "tedix:delta";

export class App {
	constructor(ctx) {
		this.kv = ctx.storage.kv;
	}
	rename({ id, title }) {
		const { version, doc } = this.kv.get("doc") ?? {
			version: 0,
			doc: { items: {} },
		};
		const change = track(doc).beginChange();
		change.state.items[id] = { title: String(title).slice(0, 200) };
		const { ops, value } = change.prepare();
		if (!ops.length) return { version };
		this.kv.put("doc", { version: version + 1, doc: value });
		this.kv.put(`ops:${version + 1}`, ops);
		this.kv.delete(`ops:${version + 1 - 100}`); // keep the last 100
		return { version: version + 1 };
	}
	changes({ since }) {
		const { version, doc } = this.kv.get("doc") ?? {
			version: 0,
			doc: { items: {} },
		};
		// A first load, or the saved data was deleted since.
		if (since == null || since > version) return { version, doc };
		const batches = [];
		for (let next = since + 1; next <= version; next++) {
			const ops = this.kv.get(`ops:${next}`);
			if (!ops) return { version, doc }; // too far behind
			batches.push(ops);
		}
		return { version, batches };
	}
}
```

```js
// client.js
import { applyImmutable } from "tedix:delta";

function show(reply) {
	if (reply.doc) doc = reply.doc;
	else for (const ops of reply.batches) doc = applyImmutable(doc, ops);
	version = reply.version;
	render(doc);
}
```

`tedix:delta` is the delta part of the open source `@earendil-works/chord`
library. It exports `track`, `appendText` and `applyImmutable`. It does not
merge two people's typing: the server applies changes in the order they
arrive, and the last save of a field wins. If a later revision of your app
stores the document in another shape, convert it once where it is loaded, raise
`version` and delete the saved operations, so every screen takes the whole
document again.

### See, download and delete saved app data

An app that declares `os.gadget.state.read` or `os.gadget.state.write` in its
manifest `capabilities` keeps durable records, one value per key. The app's
owner and people with the build role see a **Data** tab next to **History**
when they open the app. People with the use role and viewers do not, and the
API refuses their deletions.

**Data** lists the saved records in key order. Type the start of a key,
such as `sync:`, to show only matching keys. Each record shows its revision
and when it last changed; **Open** shows its value. **Download JSON** saves
every listed record, with its key, value, revision and last change, to one
file. A single download holds up to 10,000 records; for more, narrow the list
with a key prefix.

**Delete** removes one record after you confirm. The deletion names the
revision you saw. If the app changed the record after you opened the list,
nothing is deleted: the list shows the newer version, and you can delete again.
A deletion cannot be undone, and the app can save the key again later. The
workspace audit trail records who deleted which key (`os.gadget_state.deleted`).
Outside the OS, the same deletion is `delete_os_gadget_state_as_owner`.

An app that runs `server.js` also has the **Data** tab, for the same people,
with what its server code keeps with `ctx.storage.kv`. If the app also
declares durable records, choose **App state** or **Server storage** at the
top. Opening the list does not run the app: Tedix reads the storage directly.
Each server record shows its size; a value larger than 65,536 characters of
JSON, or one that cannot be written as JSON, is listed without its value.
Server storage has no revisions, so **Delete** removes whatever the key holds
when you confirm. The audit trail records who deleted which key
(`os.app_storage.deleted`). Data the app keeps with `ctx.storage.sql` does not
appear in **Data**.

### Offer file downloads

To add an **Export** menu to a workspace app, list its formats in
`config.exports` in the manifest. Each entry has a `name` shown in the menu,
a file type (`mimeType`), and a `handler` that names the function to run.

```json
{
	"version": 1,
	"exports": [
		{ "name": "CSV", "mimeType": "text/csv", "handler": "downloadCsv" },
		{
			"name": "Markdown",
			"mimeType": "text/markdown",
			"handler": "downloadMarkdown"
		}
	]
}
```

In `client.js`, register each function with the matching name. Return the
contents as text or a promise for text.

```js
tedix.registerExport("downloadCsv", () => "Month,Count\nJanuary,42\n");
tedix.registerExport("downloadMarkdown", () => "# January\nCount: 42\n");
```

Use up to 10 different menu names. The menu supports CSV (`text/csv`) and
Markdown (`text/markdown`). Each file can be up to 8 MB of UTF-8 text. The
download uses the app name and the file extension.
Leave the list out or empty to hide the menu.

The function runs in the open app with the access of the person who clicks
**Export**. It can use what they can see and call the host with their usual
permissions.

### Run app methods after an interaction, schedule, webhook, skill result or Work state

An app method can also run without anyone clicking. List the triggers in
the manifest's `config.triggers`; each one names an `id`, the `method` to
call and optional leading `args`:

```json
"triggers": [
	{ "id": "save-follow-up", "kind": "interaction", "methods": ["save", "reset"], "method": "sync" },
	{ "id": "morning", "kind": "schedule", "cron": "0 7 * * 1-5", "method": "sweep" },
	{ "id": "inbound", "kind": "webhook", "method": "receive" },
	{ "id": "scouted", "kind": "skill", "slot": "scout", "method": "review" },
	{ "id": "attention", "kind": "work", "slot": "board", "when": ["stuck", "needs_you"], "method": "triage" }
]
```

- `interaction` starts immediately after a named live app method succeeds.
  The original save returns without waiting for this background work. Preview
  calls and other triggers do not start interaction triggers. Use this for
  copying saved app data to a granted resource without giving guests edit access.
  Keep pending work in app storage and add a schedule for recovery if needed.
- `schedule` runs at each time of a five-field UTC cron. Times are checked
  every two minutes, so a cron that fires more often runs at most once per
  check.
- `webhook` runs when someone posts to the trigger's address. A builder gets
  the address and signing secret from `osAppRuntime.triggerWebhook` with the
  app scope and `triggerId`. The sender signs `<timestamp>.<raw JSON body>`
  with the secret (HMAC-SHA256, hex) and sends `X-Tedix-Timestamp` (Unix
  seconds) and `X-Tedix-Signature: sha256=<hex>`. Deliveries more than five
  minutes old, unsigned or wrongly signed get `401`. Renaming the trigger
  changes its secret.
- `skill` runs when the skill bound to the workspace slot finishes a run.
  It runs once for the newest finished run at each two-minute check.
- `work` runs when Work in the Tedix project bound to `slot` is in one of the
  `when` states: `stuck` (stalled, held, waiting for approval or blocked),
  `needs_you` (waiting on a person) or `landed_unchecked` (landed but not yet
  checked). It runs once for each item and state, and a `needs_you` item that
  asks a new question runs again. It only runs when the app's grants include
  `work.read` on that slot and the person who saved the revision is still a
  member; otherwise nothing is read or run. Each two-minute check reads at most
  20 projects, looks at the first 100 open items per trigger and starts at most
  10 runs, so a large backlog catches up over several checks. Work that was
  already stuck when you add the trigger counts as new.

The method receives the trigger's `args`, then one event object:
`{trigger, kind, firedAt}` plus `callId` and `method` for an interaction,
`body` for a webhook, `run` (`id`,
`status`, `cards`, `summary`, `error`) for a skill and `projectId`, `itemId`,
`title`, `state` and `interactionId` (or `null`) for Work. Each event runs once.
Every run appears in the app's Runs, as an app call made by
`app-trigger:<id>`.

A trigger acts for the person who saved the current app revision, with the
app's `resourceGrants` and no more than that person may do today. If they
leave the organization, the app's own code still runs but every resource
call is refused until someone saves the app again.

### Read workflow results

Bind a workspace slot to a Tedix `skill` resource and grant that slot
`skills.read`. Server code can then read that skill's saved runs and evidence:

```js
const run = await this.env.TEDIX.skillsRead("research", {
	view: "run",
	runId,
});
const output = await this.env.TEDIX.skillsRead("research", {
	view: "artifact",
	runId,
	path: "outputs/read.json",
});
```

The other views are `artifacts` (metadata, with `limit` up to 200 and
`offset`) and `timeline`. Artifact bodies must be under `outputs/` and no
larger than 256 KiB. Run reads return status, dates, execution epoch and
result, without workflow source or input parameters. Reads check the current
organization, skill, member permissions and recorded source access; retired
or revoked runs are unavailable. They never start or retry research.

An app can build a compact report from these records and cache it in app
storage. Recheck the run's access before serving cached evidence. A finished
skill trigger can pass a run ID to a refresh method; read the saved run
rather than trusting report content supplied by a caller.

### Read a project's Work board

An app can show a project's Work board as it is right now, with no copied
sheet and no sync job. Bind a workspace slot to a Tedix `project` resource
(`providerId: "tedix"`, `resourceType: "project"`, the project ID as
`providerResourceId`) and grant that slot `work.read`:

```json
"resourceGrants": [{ "slot": "board", "operations": ["work.read"] }]
```

Server code then reads the board one page at a time:

```js
const { project, rows, pagination } = await this.env.TEDIX.workRead("board", {
	limit: 50,
	offset: 0,
});
```

Each row has `id`, `title`, `workKind`, `disposition`, `priority`,
`riskLevel`, `projectId`, `createdAt` and `activeAttempt` (the agent session
working on it, or `null`). `limit` is 1 to 50; `pagination.hasMore` says
whether another page exists. Rows come only from the bound project. Passing a
different `projectId` is refused.

Other views read the same bound project:

- `{ view: "progress", projectId }` returns counts and the open items that
  need attention. Each listed item says whether it is waiting on a person
  (with the `interactionId` to answer at `/work/interactions/<id>`), held,
  blocked, landed but unverified, or stopped after its automatic retry also
  failed (`retryFailed`).
- `{ view: "ship", projectId, limit }` returns the newest pushes the
  project's repository watch recorded in the last 7 days, newest first. Each
  has `sha`, `pushedAt`, `evidenceUrl` and `shipResults`: the latest Ship
  result per surface for that commit (`green`, `occurredAt`, `evidenceUrl`).
  The first push is the branch head; the newest push with a green result is
  what Ship last reported live.
- Start a group picker with `{ view: "groups" }` on the granted project slot.
  Use the returned `project.id` and the selected group's `id` for member reads.
  Pass `nextCursor` as `cursor` to continue, with the same `projectId` to catch
  a changed binding. Each page contains up to 50 groups. If the selection
  disappears, clear its rows and reopen the picker. If the slot is denied,
  show how to check the project binding and Work access.
- `{ view: "group", projectId, epicId, limit, offset }` reads up to 20
  members, with `nextOffset` for the next page. It includes readiness,
  active agent, blockers, CI, Ship, verification evidence and reported run
  costs. A missing CI receipt, Ship result, or cost is `null`. Work linked
  from another project stays outside the results. Bind and grant that
  project in its own slot to read its Work.
- Call `{ view: "groupChanges", projectId, epicId }` before loading the
  member pages. Poll with the returned `afterSequence` for timestamped
  activity, advancing it on every response. Continue immediately when
  `hasMore` is true. Refresh the affected members by supplying up to 20
  `workItemIds` to the `group` view. The whole selection is refused if
  any ID has left the group or project. Reload member pages periodically
  to reconcile membership changes and data that changes between Work events,
  such as runner heartbeats.

Any Work slot also accepts `{ view: "deployment" }`. It asks each Tedix
surface which commit it serves right now and returns `readAt` and
`surfaces`: one `{ surface, url, sha }` each for `api`, `os` and `mcp`, where
`url` is the endpoint it read (`/health` or `/version.json`). `sha` is
`null` when that endpoint did not answer with a commit. Compare it with the
branch head from the `ship` view to see whether main is live.

Any Work slot also accepts `{ view: "runners" }`. It returns `readAt`,
`lanes` and `hours` for the organization's runners. `lanes` lists each
runner lane that reported recently: `executor`, `lane`, `machineName`,
`running`, `inFlight` (Work it is carrying now) and `lastAdmissionAt`.
`hours` lists the current and previous UTC hour, newest first, with the
`admitted`, `completed` and `failed` runs the lanes' machines recorded in
that hour. `machinesUnread` counts machines whose hourly counts could not be
read, so a missing hour is not mistaken for a quiet one. The person using
the app needs permission to read runner health.

Each read checks that the person using the app is still an active member of
the organization and records a read on the app's Runs tab. Read when the app
opens and when someone clicks Reload; the rows are not pushed to the browser.

### Browser errors on the Runs tab

When an app throws in the browser (an uncaught error, an unhandled promise
rejection or `console.error`), the live revision saves one receipt per
distinct error kind and line on the app's Runs tab. The receipt names the
revision, the kind, the line and how many times it happened. It keeps no
message text and no information about the person using the app. A revision
keeps at most 20 receipts. Drafts, previews and older revisions do not report.
The app card shows "Failing since revision N" until a newer revision runs
without errors. Reports need the `use` role at least and are rate limited. The
endpoint is `osAppRuntime.reportClientErrors`.

### Roles, errors and limits

| Role             | Allowed runtime operations                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner`, `build` | `app.call`, `outputs.read`, `outputs.versions`, `outputs.patch`, `outputs.write`, `connections.call`, `skills.read`, `skills.run`, `work.read` |
| `use`            | `app.call`, `outputs.read`, `outputs.versions`, `skills.read`, `work.read`                                                                     |
| `viewer`         | None                                                                                                                                           |

`context` exposes presentation context. Every resource operation also requires
a matching slot and operation in `resourceGrants`, plus current source access.
A `use` reviewer may save app-local KV through `app.call`; this does not grant
Output writes. Validate method arguments on the server. All callers with app
interaction access can invoke public methods; hiding a button is not access
control. Do not put protected decisions behind an unrestricted app method.

A "Can use" link lets people without a Tedix account open the app. That
normally requires every slot in `resourceGrants` to be bound to an Output
with no data from connected accounts. Grants for `connections.call`,
`skills.read`, `skills.run` and `work.read` otherwise require sign-in.

An invite-only app link can also be set to "Edit". A person you invited by
email, after confirming that email, can then save changes to the Outputs the
app is granted `outputs.write` or `outputs.patch` on. The host saves the
change; your `App` class still runs with the `use` role for that person, so
its own Output writes stay refused. A link open to anyone, or to the whole
organization, cannot be set to "Edit".

An organization owner or admin can approve an app's existing `skills.read`
slot for one "Anyone with the link" use link by calling `osShares.shares.update`
with `guestSkillReadSlots: ["research"]`. This uses the approving person's
current access to read the bound skill's evidence. It grants no other slot,
operation, app or link. The approval is pinned to the app revision and resource
binding; changing either requires approval again. The approver must remain an
active owner or admin, and source access is checked on every read. An empty
`guestSkillReadSlots` list withdraws these approvals. App code stays unchanged.

Calls accept at most 50 JSON arguments and 65,536 encoded bytes. Method names
start with a letter, contain only letters and digits, and have at most 80
characters; constructor and lifecycle methods are private. Sessions pin access,
revision and code digest. Reopen after a revision or access change.

| Bridge error code  | What to check                                                |
| ------------------ | ------------------------------------------------------------ |
| `not_permitted`    | Caller role and slot operation grant                         |
| `slot_unbound`     | Active workspace resource binding                            |
| `bad_arguments`    | Method name, slot and JSON argument limits                   |
| `too_large`        | Saved content is over the 8 MB limit; make it smaller        |
| `unknown_method`   | Use `context`, `outputs.read`, `outputs.image` or `app.call` |
| `host_unavailable` | Server call bridge is unavailable                            |
| `host_error`       | Server, capability or transport failure; inspect Runs        |

Direct API calls may return `BAD_REQUEST`, `FORBIDDEN`, `NOT_FOUND` or
`CONFLICT`. Re-read on conflict; never replay a stale write blindly. Show
failed loads and writes visibly, retain user input and offer a manual retry.
A failed load must not look like a successfully empty sheet.

When an app's page fails while someone uses it, Tedix OS shows a small bar
above it: "This app reported 3 errors." It counts uncaught errors, unhandled
promise rejections and `console.error` calls, so use `console.error` for
failures worth fixing, not for routine messages. In a workspace, **Send to
the agent** puts the last 20 errors into the chat's message box, each cut to
2 KB and with its line in `client.js` when the browser reports one. Nothing
is sent until the person sends it; they can add what they were doing first.

### Draft and review flow

For a requested new installation, create the gadget record and its initial
runtime revision with `expectedRevision: 0`. For an existing app, read the
current revision and files first. Discover the equivalents of
`osAppRuntime.saveDraft` with `expectedRevisionId` and content `{manifest, files}`,
then `osAppRuntime.draft` with the returned `proposalId` to open an isolated
preview. Code edits save proposals, not committed revisions. `mergeDraft`
compares a proposal with its base and the latest app revision; resolve conflicts
against current files and preserve concurrent edits. Leave the draft for the
person to apply in the OS. Do not apply, publish or create share links in the
authoring steps. Preview capabilities allow resource reads only; preview
ratings are separate from the committed app's storage and are not migrated.

When the installation binds `APP_DRAFT_ROOM` to the OS collaboration room,
builders can choose **Edit** on an open draft. Agents join that same
stream through `osAppRuntime.readDraftRoom` and `submitDraftChange`, using
`workspaceId`, `gadgetId`, `proposalId`, `expectedRevisionId` (the proposal's
base) and `expectedSequence`. Reading returns the current file map, including
`manifest.json`, and its OT `position`; it does not publish or save a revision.
Submit positional `CodeChange` edits computed against that snapshot, with its
`generation` and `revision`, a unique `clientId` and increasing `seq` starting
at 1. Retry an uncertain request with the same client and sequence so the room
can recognize it. The server supplies the verified author and transforms edits
through the existing stream before broadcasting them to the open editors.
On a stale proposal or an unavailable stream, read again and compare before
recomputing the edit. Shared edits still need **Save shared draft** before
preview and review; acceptance remains a separate decision. Reconnect recovery
retains unsynced code for copying and comparison rather than silently replacing
it with another editor's version.
Shared editing currently refuses a source file named `manifest.json` so it
cannot be confused with the app manifest; source API edits preserve that file.

Before handing off, check:

- Colour everything with the `--tedix-*` variables above, each with a
  fallback, and do not set `color-scheme` yourself. Check the app in light and
  in dark.
- Write plain copy in the language your organization uses and keep every
  visible word in the app settings. Use visible keyboard focus, labelled
  controls and touch targets of at least 44 × 44 CSS pixels.
- Test at 375px phone width and desktop, with long text, loading, empty and
  error states. Exercise tabs, rating, reload and reset confirmation.
- Include the app's README with bindings, column mapping, shared or personal
  storage semantics and checks. Read back the draft and record its OS link
  and evidence on Work. Distinguish simulated checks from live runtime proof.
- Never publish while authoring.

## Add another built-in app

Put the settings schema in `packages/api-contract/src/schemas/` and check it
in `OsGadgetManifestWriteSchema`, put the engine in `apps/os/src/lib/` with
unit tests, register its entry in `workspace-app-renderer.tsx`, and build the
screen from `@/components/kumo/*`. Read and write through the existing OS
queries and the generated `osQuery` keys. Expose its actions as WebMCP tools
as described above.

## Traps

- Tenant choices belong in `config`. Hardcoding a workspace, sheet id or
  column in code breaks the next tenant.
- Reads stay lenient: only writes check `config`, so an old revision never
  becomes unreadable after the schema changes.
- A range write must fit the sheet's current columns. Write one rectangle
  and copy the current values of any column between the ones you change.
- Write verdicts with `expectedRevision` and retry once on a conflict; a
  factory may add a sheet or row at the same time.
- In chat, Home reads a verdict such as "mark it useful: great angle" like
  any other message and proposes the sheet write itself. Name the card and
  the sheet in the request when the conversation does not make them clear.
- Never claim an action happened because the done column says `yes`. It
  records a decision; the provider's own record is the proof.

## Sidebar pages: Computers and Usage

**Computers** and **Usage** in the sidebar each show an app. Without one of
your own, Tedix shows its built-in app: Computers (`tedix:app/computers`)
lists the computers your agents run on, what each agent is doing and how much
of each plan is left, then the shared limits under **Limits**; Usage
(`tedix:app/usage`) shows what agents used and cost, then budgets.

To show your own app there, set `navigation: {"sidebar": "computers"}` or
`{"sidebar": "usage"}` on its manifest. The built-in Computers app takes
`config: {"version": 1}` and an optional `sections` list, for example
`["computers"]` to hide Limits. Discovery uses the viewer's accessible
workspaces, and the oldest active app wins when several choose the same page.
Placing an app on a page never grants access to the data it reads.

## Work: Activity and Decisions

Work opens the installed Activity app unless a Work app declares
`navigation.workDefault: true`. **Decide** opens the installed Decisions and
shows its current personal inbox count, including Work and runtime approvals.
A `+` means another page may contain more choices. The phone bar has only
**Activity** and **Decisions**; there is no Work tab bar or More menu.

Set `navigation: {"work": "feed"}` or `{"work": "deck"}` on the corresponding
app manifest to choose its Work role. Existing Activity and Decisions apps opted into
`navigation.board` also work. Discovery uses the viewer's accessible workspaces;
installing an app never grants access. If several apps declare the same role,
explicit role links select the oldest active app, with its id breaking
creation-time ties.
Other apps opted into `navigation.board` appear under **Apps** in Activity.

To start in Decisions, set `navigation: {"work": "deck", "workDefault": true}` on its
installed manifest. An explicit `view` or `app` in the URL still wins. If several
accessible Work apps declare the default, the same oldest-app order breaks ties.
An app without a Work role cannot become the Work start app.

Activity header summarizes choices due today, sessions currently reporting
work in its projects, and the earliest known unresolved deadline. This is
reported activity, not human online presence. Counts and deadlines describe
loaded records; unread sources stay visibly unavailable.

Use `/work?tab=in-progress` for Activity and `/work?tab=needs-you&type=decisions` for Decisions.
Links to other Work apps select the installed app for that role.

Each organization gets its own Activity and Decisions gadgets in its Work
workspace. Choose **Customize** to set how many posts appear at once in
Activity or choose compact or full decision cards. Saving changes the gadget
for the organization. Each person can still choose their own card layout.
Choose **Open gadget** for its workspace, code and revision history.

For a different layout, build a runtime gadget in that same workspace. Set
`config.presentationGadgetId` on Activity or Decisions to the new gadget's ID.
Everyone who can open the gadget sees its current saved version. **Show standard
view** opens the original feed or decision cards. Links to specific projects,
days and filtered queues still open their standard view. Remove
`presentationGadgetId` to restore the standard layout for everyone.

Work Item, project, request, run and receipt links remain direct. Office keeps
the personal request ledger and Support section. The existing Attention app
can use `config: {"scope": "personal"}` to show personal session activity and
request filing controls; omission keeps it scoped to its containing workspace.
