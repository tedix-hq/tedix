# Workspace objects

One object per workspace. It holds the workspace's documents, sheets and
presentations, its conversation, and the record of every change, and it
streams the model's answer.

## What a turn does

1. A user message arrives (`sendTurn`). The object writes a `turn_started`
   event and answers at once with a turn id and a sequence number.
2. The model gets a system prompt whose first part never changes for a
   workspace (rules plus a sandbox method index with types available via `describe_binding`),
   so the provider caches it, and a short second part (workspace name, time,
   the guest tedi's persona when one runs).
3. The model writes JavaScript. A separate Durable Object for each run
   loads and runs it in a fresh Worker with no network;
   its `env.outputs`, `env.apps`, `env.resources` and `env.work` are stubs
   that call back into this object. Every call is checked and recorded by the
   shared adapters (`@tedix/agent-governance`): reads pass, and the agent's
   own create or edit of a doc, sheet or deck is staged or applies at once
   (see below). Other canonical writes hold for approval. App file tools stage changes in
   one conversation draft on a pinned revision. The draft files and sequence
   let clients preview edits while the turn runs. When approval is needed,
   one draft card in chat offers Review, Accept and publish, and Discard.
   `env.apps.publishDraft` publishes the conversation's exact last-written
   sequence in Auto for the signed-in person's own message, within the
   workspace's configured limit. Other modes use that same card; Read only refuses. The existing
   app decision API checks build access and validates and saves one revision
   on acceptance, or discards the draft on rejection. Decisions in the app
   pane also resolve the chat card, which stays in the transcript.
   Restoring a previous revision preserves history; a moved base requires
   rebasing before acceptance. `env.apps.waitingChanges` lists changes made
   elsewhere, and `env.apps.takeOver`, when a person with build access asks,
   moves one into this conversation's draft on the current revision. Files
   both sides edited keep the current text and return all three versions for
   the agent to combine; such a draft always waits for its card, even in Auto.
   `env.apps.create({ name, files })` makes a new app. Its name and files
   are checked first (the same source check an app edit gets), so a card is
   shown only for an app that loads. Creating the app and granting optional
   read-only access to workspace files run in effective Auto and ask in the
   two asking modes. Read only blocks both. A successful creation returns
   revision 1. When approval was needed, `approval.executed` names the app
   so the card can open it.
   Each call has a change record; canonical writes include revision and undo
   information. `env.views.show` changes no data: it puts a live view
   (a `view.shown` event) under the answer, which the chat renders in the
   same sandboxed widget frame tedi chat uses.
   `env.resources.list()` shows each connected source with its slot, service,
   whether it reads through each person's own account or one the organization
   shares, the access it grants, and whether the person the turn acts for has
   that account connected. It names no owner and holds no credential.
   `env.accounts` reads a source through its reviewed read tools. Its
   `describe` result also lists reviewed `writeTools` for writable sources.
   `write(resourceId, toolName, args)` queues an exact change for the person's
   approval, including in Auto. Approval runs it once through the gateway;
   changed resources, accounts, tools or arguments require a new approval.
   Read only refuses writes. Apps retain their read-only connection boundary.
   `env.resources.available()` lists the sending person's unlinked accounts
   using the Connections page inventory. `env.resources.requestLink({
   connections: [id, ...], reason })` proposes relevant accounts together in
   one card. It adds nothing until the person selects the accounts and clicks
   "Add to workspace". That action requires workspace build or owner access
   and uses the source attachment path; the next turn sees the added sources.
   Shared chat events hold opaque choices, not personal-account labels.
   `env.resources.requestConnection({ resourceId, reason })` is a read that
   changes nothing: for a source the person has not connected it records a
   `connection.requested` event, which the chat shows as a "Connect" card
   linking to the person's own accounts or the organization's connections.
   Pass `providerId` and `connectionScope` instead of `resourceId` to ask for
   a service not connected yet. Sign-in and consent stay with the person.
   `env.web.fetch(url)` reads a public https page from this object, not the
   sandbox (`src/web.ts`): private, local and internal addresses are refused,
   also after a redirect; size and time are bounded and HTML comes back as
   fenced readable text. In Ask every time, the first page from a domain in a
   conversation asks for approval. Later pages on that domain load directly.
   `env.tedi` (`src/tedi.ts`) reaches the answering tedi's own skills and
   connected tools through its own object. It works only on a turn a
   signed-in person sent to a tedi they may pick, not from an app, a tedi
   or a schedule. Each call sends who sent the turn and whether anyone else
   can open the workspace, read live; the tedi's object decides from that.
   Results come back fenced. Signed-out browser calls in a private chat
   follow the tedi's browser policy. Always allow runs directly; Ask shows
   an `approval.requested` card that runs the saved call when approved.
   Read only blocks these calls. A connected tool that needs a decision
   becomes a `tedi_approval.requested` card. An eligible approver can review
   and approve the exact provider call in chat. The card also links to Tedix's
   approvals. The Gmail draft card reads the approved execution receipt to
   show the draft link to an authorized viewer. After the reply,
   the finished turn is handed to the tedi once so it can learn from it.
   A call that fails ends that call, not the turn (`src/call-failure.ts`).
   Refused arguments, a stale `expectedRevision`, an unknown file, a tool
   that throws anything at all, code that throws, does not load or runs out
   of time: each comes back as that call's error with the reason, the model
   corrects it, and the turn goes on. Text holding half of a character (an
   emoji cut in two) is refused before any check or card, because it could
   not be saved as written. Code that runs past 60 s is no longer waited
   for, and the model is told its earlier calls may have applied. The code
   itself cannot be halted, so each run has its own id and the workspace
   accepts calls only from the run the turn is waiting for: code that timed
   out, failed or finished changes nothing afterwards.
   Only a failed model request or a result that cannot be stored ends the
   turn.
   A held write pauses the script that made it, on a turn a person sent. The
   person decides on the card or in the chat's "Waiting for you" tray. When
   every call the script waits for is held, Pi parks the turn and the
   workspace can sleep. A decision wakes it: the script runs again from its
   start, calls it already made are answered from `binding_calls` in the
   order they first came back, and it goes on where it stopped. The decided
   call has run once; a denied one throws. The sandbox gives a script the same
   clock and random values in every run, so it takes the same path; a call
   whose arguments changed anyway is refused and nothing is sent. An action
   cut off halfway is reported as unknown and never sent again.
   A message the person sends meanwhile, or 24 hours without a decision, ends
   the wait: the call throws "Approval required", the card stays open, and the
   model answers. Turns sent from an app, a tedi or a schedule never pause, and
   neither do background commands, which report by themselves: their held calls
   throw "Approval required" at once. The next turn's prompt
   lists the proposals still waiting, and a decision nobody's script waits for
   is answered by one turn (after a working turn finishes or, after a Stop,
   with the person's next message).
   Each decision takes its request before applying it. A second decision on
   the same request, from another person, another tab or a retry, changes
   nothing: it waits for the first to land and is answered `alreadyDecided`
   with what the first one did, so a change is never applied twice.
   Staged changes (`src/staged-changes.ts`): in "Ask every time" and "Ask
   for changes", on a turn a signed-in person sent themself, creating or
   editing a doc, sheet or deck and filing, commenting on or accepting a
   Work Item is staged instead of waiting. The gate's fourth outcome next to
   run, ask and refuse (`stagesCall` in `src/approval-modes.ts`) still holds
   the call; the write runs against the conversation's pending layer
   (`staged_changes`, beside `approvals`). The agent gets the staged result
   with a "staged" note, and its later reads in the same conversation show
   the staged state; other conversations, people and the API see the real
   data. Each staged change is an approval row holding the exact call that
   accepting it runs (`outputs.revise` at the pinned base revision,
   `outputs.create`, or the Work call as asked), so acceptance goes through
   the same gate, receipt and change ledger as a card. Edits of one file in
   one conversation fold into one change (`approval.restaged`). The chat
   lists every staged change on one review card per conversation, with
   Accept all, Discard all and per-row Accept or Reject; the conversation's
   app drafts appear on that card too. A file whose revision moved is
   reported stale and nothing is written. A Work call on a Work Item staged
   in the same chat depends on it: it waits for that item, and rejecting the
   item rejects it too (`dependsOnRejected`). Undecided staged changes expire
   24 hours after their last edit (`expired`). Outside staging, a write to
   something with a staged change in that chat is refused. Removing
   content, deleting, sharing, another organization, outside messages,
   publishing, money and connected outside services never stage.
   Otherwise, creating or editing a doc, sheet or deck does not wait
   (`src/auto-approval.ts`): in Auto, and on turns sent from an app, a tedi
   or a schedule. The write is applied in the same turn and the
   model gets the saved file, or the error, as the call's result. It is
   recorded under whoever the turn acts for as `approval.requested`,
   `approval.decided` (both with `automatic: true`) and `approval.executed`,
   so the chat shows an applied change, not a card to decide, and the
   activity feed records `approval.automatic` instead of a request. Undo and
   version history are the way back. In Auto, a tedi can remove content
   from a file it created in the same conversation. Other content removals
   (an `ops` entry named delete, remove or archive), deleting a whole file,
   sharing, a new app, web pages and anything outside the workspace still
   wait for a person.
4. Steps and tokens land in an event ledger first and are pushed to
   WebSocket subscribers. A late subscriber replays from any sequence number.
5. The user's message, each model message and each tool result are saved
   to the conversation as they finish, so a stopped, failed or restarted
   turn keeps what it already did. The next turn sees that history; a tool
   call left without a result gets one saying it may not have finished.
   Stop is stored as `cancelled`. The chat offers Continue after a stop.
6. A turn runs on Pi Durable in a facet per conversation
   (`workspace-pi-facet.ts`), so the object itself stays responsive. Pi keeps
   the turn's progress: after a restart the turn goes on where it was, and an
   action whose result was lost is reported as unknown, never sent again.
   History that no longer fits the model is summarised before the turn starts.
   Deleting or moving a conversation away deletes its facet and the facet's store.
7. One conversation has one working turn. A message sent while it works
   starts no second turn: it is queued (`message.queued`) and the turn reads
   it after its current tool results, before its next model call
   (`message.read`), as the person's message in that turn. When the turn
   ends first, the oldest unread message starts the next turn and that turn
   reads the rest. Stop hands unread messages back (`message.returned`), and
   the chat puts their text back into the composer.

## Attached files

An attached upload (plain text, Markdown, JSON, code or config file,
spreadsheet, Word, PowerPoint or PDF) reaches the model as text. A file named
as plain text whose bytes are not valid UTF-8 is treated as having no text.
The workspace object reads plain text and delimited tables from their original
uploads. For Office documents and PDFs, it reads the text kept during upload.
Attached files share 32K characters of text in
one message: a file that fits is given whole, a longer one as its first whole
lines with a note of the lines shown. The agent reads the rest with
`env.outputs.readFileText({ outputId, startLine, lineCount })`, which returns
whole lines up to about 28,000 characters and the line to continue from, or
finds lines with `env.outputs.searchFileText({ outputId, query })` (100
matches a call). Both are reads and never wait for approval. Chat reports
which pages of a scanned PDF it could not read when the converter supplies
page numbers. It does not transcribe text in images. An Office document or PDF
without a retained conversion may need to be uploaded again.

An agent can also view a PNG, JPEG or WebP Output without attaching it:
`env.outputs.viewImage({ outputId })` makes the picture available to an
image-capable model. These pictures and attached images share a limit of
five images and 8 MiB per model request. Chat history keeps file references;
the image bytes are loaded for the model request.

## Surfaces

- RPC through the `InternalEntrypoint` service binding: `sendTurn`,
  `cancelTurn`, `readEvents`, `readLedger` (history paging),
  `listConversations`, `readTurn`, `awaitTurn`, `readChangeRecords`,
  `readMessages`, `decideApproval`.
  Its `ownedMemory` storage port routes organization, workspace and personal
  memory by explicit owner. It checks container access from the gateway's
  authenticated context; operation permissions and per-fact visibility and
  use-policy checks belong to the gateway. Organization memory does not
  require membership in a project workspace.
  `ownedTediMemory` serves an organization's tedi memory documents once they
  have moved to its owner object. `moveTediMemory(organizationId, action,
  operatorId)` is the operator port: `abort` stops an unfinished
  import and `restore` copies the rows back to core. Each returns the
  parity report; see `packages/db/README.md`.
- WebSocket: forward the upgrade to `InternalEntrypoint.fetch` with
  `X-Workspace-Org`, `X-Workspace-Id`, `X-Workspace-Actor-Id` and a path
  ending in `/subscribe`. Client frames are in
  `src/wire-client-frames.ts`, the object's in `src/wire-control-frames.ts` and
  `src/wire-events.ts`. The client sends, among others,
  `subscribe`, `send_turn`, `decide_approval`, `decide_approvals` (several
  approvals from any conversation, decided one at a time in the order given;
  the run stops at the first change that fails to apply or that someone
  decided the other way, and each conversation continues with one turn; the
  deciding socket gets `approvals.decided` with how far it got),
  `cancel_turn`, `rename_conversation`,
  `archive_conversation` (`archived: false` restores; `hello` lists archived
  conversations in `archived`), `delete_conversation` (refused while a reply
  is working; every socket gets `conversation.deleted`), `ping`; the
  object answers with ledger events (`turn.started`, `assistant.delta`,
  `reply.restarted` (a cut-off model call is made again; the reply text after
  its `afterSeq` no longer counts), `step.started`/`step.finished`, `approval.requested`, `turn.finished`, …)
  that each carry a `seq` cursor, plus `hello`, `turn.accepted` and `error`.
  `hello` lists every request in the workspace still waiting for a person
  (`waiting`), and a waiting request and its decision are sent to every open
  chat, also one that follows another conversation, so each chat can show
  and decide all of them.
- MCP: the gateway forwards `POST /mcp/workspaces/{workspaceId}` here with the
  caller's principal; tools are `send_turn`, `read_turn`, `read_events`,
  `read_change_records`, `describe_binding`. Forwarded requests carry
  `X-Workspace-Actor-Id`, `X-Workspace-Actor-Kind` and `X-Workspace-Scopes`.
  The object checks the current workspace permission graph on each call.
  Chat history, turns and approvals require build access. Use access allows
  interaction with deployed apps. Open chat sockets recheck before each action,
  replay and outbound event, closing when access falls. A personal tedi needs
  its active owner binding and the operation's scopes. Guest selection cannot
  impersonate another person's personal tedi.
- Local demo only: `POST /local-demo/workspaces/{org}/{workspace}` seeds the
  sample files and recorded chats once, guarded by the launcher's
  `LOCAL_WORKSPACE_SEED_TOKEN`.
  For a permanently deleted workspace it writes nothing and returns
  `purged: true`; the launcher then removes the row its SQL seed put back.
  It is not served outside `ENVIRONMENT=development`.

## Workspace memory

`env.memory` uses `SqlMemoryAdapter` in the workspace object's SQLite.
`write({ key, value })` saves a pending revision with the turn's actor and
source (including its turn ID); code cannot supply its own provenance or
mark the write approved. Values must be JSON. `read(key)` returns the newest
revision as `current` and the newest approved revision as `approved`.
`list(prefix)` and `history(key)` expose the stored revisions and their source.

`review({ revisionId, decision: "approve" | "reject", note? })` decides a
pending revision once. `rollback({ key, toRevisionId })` appends the earlier
value with the rollback turn's provenance and `rolledBackFrom`, preserving
history. Restoring an approved revision stays approved; other restorations
need review. Writes, review and rollback use the existing approval cards and
change records. Review records name the person who approved that decision.
All six methods are available through the sandbox loopback.

This workspace memory is separate from the owner-scoped graph storage port
`ownedMemory`; organization and personal graph memory retain their existing
routing and policy checks.

## Data

The object extends the tenant store from `@tedix/db/tenant-store/store`:
its own SQLite with the workspace's output rows (bodies stay in R2 by
digest) and the memory tables. The store initializes from the workspace's
directory row on first document or resource use if creation did not initialize
it. A missing directory row is refused. Apps and Work items are read from the core
database. Chat lists, turn reads and socket replay use only the native chat
tables.

## Check it

```bash
bun run --cwd apps/workspace-do type-check
bun run --cwd apps/workspace-do test:run
bun scripts/lint-loader-sandbox.ts --strict
```

`scripts/bench.ts` times one question against a live workspace through the
MCP gateway and prints time to first text and total time.

## Model and usage in chat

The chat picker offers the organization's published model catalog, in its order
and with its names, limited to entries this deployment can run
(`src/model-catalog.ts`). Azure needs its resource/deployment and AI Gateway settings.
Workers AI needs an executable AI Gateway transport and the deployment-owned
`AI_GATEWAY_AUTO_ALLOWED_MODELS` comma-separated list of exact `@cf/owner/model`
IDs. An in-account `AI` binding with `AI_GATEWAY_BINDING_PROVIDERS=workers-ai`
uses the binding transport; otherwise the shared gateway transport needs its
account and token settings. Gateway credentials stay authoritative; provider
credentials are stripped from SDK requests. Unconfigured IDs are rejected
before writing a turn, and the selected ID reaches both local and isolated
execution. The first offered model is the default, unless a picked tedi answers
and the administrator set a default for a person's chat. Workspace chat still requires build access.

Chat labels the selected model until the provider reports its model
name. Input and output totals include all model calls and compaction; cached
input is a subset of input. Missing provider usage stays unavailable, and totals
with missing calls are marked partial. Model and usage events replay with the
turn, including available receipts before a later failure. Cost comes
from the provider rate table (`src/pricing.ts`); partial usage or a missing or
ambiguous rate shows the reason instead of a price.

## Rebuild Home chat titles after restore

After restoring a workspace object, call the trusted `InternalEntrypoint`
service binding's `rebuildPersonChats(scope, previousUserIds)`. Pass the
pre-restore participant IDs as `previousUserIds`, including people whose turns
are absent from the restored store. Current participants are included
from the restored turns. An absent person's empty snapshot clears stale titles.
This operation reads only workspace chat titles and times; Home threads and
personal, workspace and organization memory keep their existing owners.

Each send reads the personal index's sequence before building a fresh snapshot
and advances past both that sequence and the producer's sequence. This recovers
when the producer is restored behind its index. Delayed snapshots still carry
their original sequence and cannot replace the rebuilt list. Failed deliveries
stay pending for the next activity flush or rebuild.

Home checks current access before listing titles, and opening a chat checks
access again. The list reads at most 200 index entries. Its access and name
lookup budget is five Postgres statements plus one personal-index RPC. The focused
API test measures the whole router call, including middleware and response
validation, against a 1,000 ms local budget with 200 distinct workspaces. Local latency
does not establish the cost of deployed authentication and transport.

## Workspace table versions

`workspace_schema_version` records the version and application time of the
WorkspaceDO-owned tables, separately from TenantStore's generated Drizzle
chain. `WORKSPACE_SCHEMA_VERSION` in `src/workspace-schema.ts` is the current
version. A store on an older version creates its missing tables and columns when
it opens; the changes and the version record commit together with
`transactionSync`. A store newer than the Worker is refused.

Future table changes must advance the WorkspaceDO version and supply the
corresponding migration.

## Organization Work store

Each organization has its own SQLite store for its computer calls, connection
leases and workstation lease details; the API names the organization on every
call. Postgres keeps the rest of the organization's Work: Work Items, Attempts,
approvals, requests and agent sessions.
This config declares the `ORGANIZATION_INTERACTIONS` binding to
`OrganizationInteractionStore` and its v3 SQLite class migration.

The store keeps the organization's machine queue: queued calls with
their input, claims and answers, and the machine connection lease epoch. A
claim round names the epoch it holds and is refused whole, before it claims or
stores anything, once a newer connection has taken the lease. The connection
acknowledges an answer only when the store reports it stored (or already
stored for the same reporter), so an answer refused because the reporter no
longer owns the claim stays unanswered and is sent again. The shared store
keeps only the machine's last-poll time for these calls. New workstation
leases store capabilities, adapters, approval IDs, artifact references and metadata in
immutable organization-local revisions. The shared lease row points at a
revision only after it exists. Reads follow that pointer; older leases still
read their inline fields. Status, owner and metadata used for readiness and
tracing stay in Postgres only, as do body-generation credentials.
`organizationMachineStateExport` and `organizationMachineStateRestore` move the
whole state between stores: a restore needs the person who authorized it, only
fills gaps, never reopens a finished call, and a repeated restore id changes
nothing. The API's `restoreOrganizationMachineState` refuses anyone who is not
an organization administrator.

A person's plain coordination update uses `coordination_update` with
`metadata: { delivery: "none" }` and no artifact, on a request with empty
metadata. Send a client-generated `responseId` and reuse it with the same
payload when retrying; without one the API picks an ID and a retry is a new
update. Other updates cannot use this key.

The owner can undo a delegated decision to withdraw any remaining execution
authority. Undo retains the original reviewer, choice, reason and timestamp
alongside the revocation time. A repeated Undo returns the existing result.
Replaying the approval after Undo cannot reopen the request or run its effect.
