---
sidebar:
  order: 36
title: "Workspaces"
topic: "Platform"
resource_type: guide
description: "What a workspace is now, what happens when you ask it something, what it records, how approvals appear, and what running workspaces yourself needs."
summary: "An operator's guide to the workspace object: the data it owns, the agent it runs, its records and approvals, and self-hosting needs"
read_when:
  - Operating workspaces for an organization
  - Understanding what a workspace records and where its approvals appear
  - Checking what a self-hosted installation needs for workspaces
visibility: public
---

# Workspaces

A workspace is the place in Tedix OS where one line of work keeps its
things: its documents, sheets and presentations with their revision
history, its conversations, and its memory. Each workspace is one object —
it holds its own data and runs its own agent in the same place. A question
asked in a workspace is answered next to its data, not relayed to a shared
service and back.

The documents, sheets and slides in a workspace appear in
[Files](./files.md), where you can open, version, share and export them.

Workspaces belong to the organization. A workspace still links to Work
projects, carries installed apps and connected resources, and a tedi can
work inside one as a guest under its own name and permissions. The things a
workspace does not own — the organization's Home conversation, its Work
board, the directory of workspaces — stay in the organization's shared
store.

## Ask a workspace something

Open a workspace in Tedix OS and use its chat. An agent connected to your
organization can ask the same workspace through its workspace tools.

Click **Add files** (+) beside the message box to open **Add to your message**.
Select a file from the list, choose **Browse all files** to see more, or choose
**Upload files** to add files from your device. You can add up to five files
and remove a selection before sending. The workspace checks access again when
you send and includes the saved contents of the selected files, up to 8,000
bytes in total. A file that does not fit in that limit is sent as a reference
instead, and the agent reads its current contents with `env.outputs.get`. The
message records the selected file names and revision numbers; opening a file
shows its current version. The conversation retains the contents used for that
turn.

Uploading a file saves it to the workspace chat. An uploaded plain-text file
(such as .txt, .md, .csv or .json) attaches its text to your message the same
way a native file does, under its file name and revision. Word, PowerPoint,
spreadsheet and PDF uploads attach their text too. A long file gives its first
lines and says how to read the rest, and the message stays within the turn's
64 KB limit. Images, videos and connected-source content are not read as text
through this selector. Selecting an unsupported or unavailable file shows an
error and does not start a turn. Your message and file selections remain
editable so you can remove the file and try again.

The workspace agent can create apps and propose edits to their files for
review. In a conversation you start, it can read linked accounts through
their configured read tools and propose changes through configured write
tools. Connected-account changes wait for your approval, including in Auto.
The review names the source, tool and arguments; accepting runs that exact
call once. Rejecting sends nothing. A personal account needs its own person's
approval; a shared account needs someone with build or owner access.
The linked source must allow writes, and the connected account must already
have the service's required permissions. Read only refuses changes. Apps
themselves still use read-only connection tools.

To ask something without interrupting a chat, open a side chat: select text in
a reply and choose **Ask in side chat**, or choose **Side chat** from the **+**
menu of the side panel. A side chat is private to you. It can read the latest
messages of the chat it belongs to, as long as you can open that chat. **Chat
details** lists the chat's side chats and its automations: the reminders and
repeating tasks you or a tedi set there. You can edit, pause, run or remove
each one.

You can ask for parts of one message to go to different tedis. For example,
"Have Amelia check the contract and Sam draft the invitation, and suggest a date
yourself." Each named tedi starts on its part at once, in a side chat of this
chat, with your access and the approval mode of this chat. A card shows what it
is doing and lets you stop it or open its chat. Its answer appears in this chat
when it is done, or a line saying that it did not finish. One tedi's part cannot
use what another one finds; ask for that in your next message.

On a wide screen, the agent runs a chat started and the files it made or changed
open in tabs in the side panel, so you stay in the chat. Choose **Open task** on
a run card, **Changes** on a coding run, or a file link in a reply, or pick any
of them from the **+** menu. A run tab shows its steps and status and lets you
stop it. Cmd-click (Ctrl-click on Windows and Linux) opens the full page
instead. The tabs of each chat are kept in your browser and are still there
after you reload. Reviewing changes needs the same access as on the task page.

You can ask a tedi about your own Gmail or another personal account in a
chat only you can open. Your message is the permission for that one request:
the tedi may read, but not send or change anything, and the reply's steps show
**Read your Gmail for this request**. Each read is recorded in the
organization's audit log. If anyone else can open the workspace, or the tedi
runs on a schedule, it cannot read your personal account. A tedi does not add
anything from such a chat to what it remembers.

When you send a message, the workspace's agent answers in steps:

1. It reads your message and decides what it needs: the workspace's
   documents, its apps, its connected resources, or the Work items of the
   projects the workspace is linked to.
2. For each step it writes a small program that runs inside the workspace.
   The program cannot reach the network; the only things it can call are
   this workspace's own data and tools.
3. Every call is checked before it runs. Routine reads run immediately.
   Changes are recorded. The [approval mode](#workspace-chat-approval-modes)
   determines which steps wait for a decision.
4. You watch the steps as they happen, then read the answer. The exchange
   is saved as a turn you can read back later.

## Manage your team from a chat

In a private workspace nobody else can open, the workspace agent or a tedi can
look up members, tedis, skills, app assignments, goals and feedback for you,
and change them when you ask. For example, "Invite sam@example.com as a
member" or "Draft a skill from what we just did and give it to Finance".

It can also read a tedi's email inbox, past runs and versions of a skill, the
reasons tedis recorded for their decisions, and suggestions from the feedback
you gave. For example, "What came into Support's inbox today?" or "Why did last
night's report run fail?". Reading an email here does not mark it as read.

It acts with your role, so it can do only what you could do on the Team and
Skills pages. Invitations, role changes, new tedis, app assignments, a tedi's
email addresses and setting or removing a skill's schedule always show a card
first, and only you can approve it. A drafted skill does nothing
until you turn it on from the Skills page.

Do these on their own pages: decide a tedi's approval requests, add secrets or
channel sign-ins, change a tedi's tool policy, model or budget, review a
learning suggestion, give a member extra permissions, start a skill that deletes or overwrites, and delete a tedi.

## Chat commands

Type `/` at the start of the message box to see these, above the commands
that come from your skills and apps.

| Command           | What it does                                                                   |
| ----------------- | ------------------------------------------------------------------------------ |
| `/side question`  | Opens a side chat and asks it the question.                                    |
| `/fork`           | Starts a new chat with the conversation up to the last finished reply.         |
| `/compact`        | Summarizes older messages for the agent. The latest exchange stays as written. |
| `/clear`          | The agent starts fresh. Earlier messages stay visible above a divider.         |
| `/goal criterion` | The agent keeps working, one turn after another, until the criterion is met.   |
| `/goal`           | Shows the current goal. `/goal clear` removes it and stops its work.           |

Wait for a reply to finish, or press Stop, before using a command; only
`/goal clear` works while the agent is replying. `/compact` calls a model
and is billed like a reply.

A goal gets at most 10 turns. It ends when the agent reports the goal met,
when you clear it or press Stop, at the turn limit, or when a reply fails,
including when your credit limit refuses the next model call. The agent
pauses a goal when it needs something from you or a change waits for your
approval; answer or decide, and the goal goes on. A met goal is the agent's
own report, so check the result.

## Work access in chat

The workspace agent and a guest tedi can report on Work that you can open
on the Work page and through the Work API. The Work board is shared within
the organization, including tasks assigned to another person. A private
review project's Work is available to organization owners and admins.
Shared workspaces limit Work reads to linked projects and keep private
review Work out of the conversation. A guest tedi also needs its own
access to the Work it reads.

For dated questions such as how many changes went live yesterday, both
agents use Work Insights. Its counts are recorded events on Work you can
open, within the selected filters. Recent examples are taken from the
same set of events.

## Reminders and repeating tasks

Ask the workspace agent or a tedi for a reminder, for example “remind me in
2 minutes”. It confirms the time, then posts the reminder in the same
conversation when it is due. You can also ask it to repeat a reminder.
You can also ask for a task on a fixed interval, such as “summarize workspace
changes every hour”. The tedi you asked, or the workspace agent, answers each
run in the same conversation. A run uses the workspace's own permissions: it
cannot read your personal accounts, memory or connected tools.

In the same conversation, ask the agent to list, change, pause, resume, run now
or cancel your schedules. A tedi changes and runs only its own tasks; it can
cancel any schedule you created there. Resuming skips the runs missed while
paused. Read only refuses changes to schedules. A task pauses itself when the
tedi that set it can no longer answer you. Deleting or moving the conversation
removes its schedules, and a schedule stops when you lose access to the
workspace.

## Connect a Drive file or folder

In the workspace's connected resources, choose your Google Drive account,
select **Drive file** or **Drive folder**, and enter its ID from Drive.
Choose **Read-only** (the default) or **Read and write**. The saved choice
uses `providerAccess.canWrite`; it does not expand the connected account's
Google permissions. A read-only resource refuses changes. Selecting read
and write does not bypass approval or enable an unsupported write action.

Ask workspace chat to list a connected Drive folder or read a file from it.
It can list direct children and continue through additional pages. Attach a
subfolder separately to list its contents. Shortcuts do not give the agent
access to their targets. To read a personal Drive resource, start the chat
as the owner of the linked account. Shared Drive accounts use the
organization's access settings.

Workspace chat uses `env.resources.listDriveFiles` and
`env.resources.readDriveFile`. Connected agents can use
`list_os_workspace_drive_files` and `read_os_workspace_drive_file`.
Both take the folder resource ID and, for a read, a listed `fileId`.
For an individually attached file, omit `fileId`.

Reads return up to 8,192 bytes as base64, including binary files. Decode
text files using their encoding. Continue at `nextByteOffset`, passing the
returned file `version` as `expectedVersion` when available to detect changes
between ranges. A null next offset means the read reached the end. Reading
a PDF's raw bytes uses the same tool. The separate PDF text tool retains its
2 MB conversion limit.

Google Docs, Sheets and Slides are exported before reading. The result
names the export's MIME type. Pass it as `exportMimeType` on later ranges.
Google's synchronous export limit is 10 MB. See Google's
[download and export guide](https://developers.google.com/workspace/drive/api/guides/manage-downloads).

Every read checks the current workspace resource, account access and folder
membership. The attachment selector does not attach connected Drive files.
Content the agent reads may appear in the saved conversation.

## What the workspace records

The workspace keeps its conversations and change records next to its data.
Its Activity view shows recent recorded file changes that you can access.
That list can be incomplete; it does not show every agent action. Open the
conversation to review its steps and approval results. The workspace stays
the source of truth for its own data.

- **Conversations and turns.** Each question, the steps the agent took and
  the answer, with who asked: a person, a tedi or an external agent.
- **Change records.** One record per action: what was called, the revision
  before and after, who or what did it, and how to undo it. The record is
  append-only; nothing edits history.
- **Approvals.** What the agent asked to do, the reason and policy it
  cited, who approved or denied, and when.
- **Revisions.** Every save of a document, sheet or presentation is a new
  revision; older ones stay readable.

## How approvals appear

When a step would change something and policy says a person decides, the
turn pauses and a card appears in the conversation. It shows what the agent
wants to do, why, and under which policy. Approve applies the change and
the agent continues; Deny stops that action, and the agent does not retry
it. The decision is recorded with the name of who made it.

## Workspace Chat approval modes

Open **Chat settings → Approval mode** under the message box to pick how
often your own chat turns ask. People with build access can set the
workspace limit under **Workspace actions → Edit workspace → Most freedom
members may give the agent**. The initial limit is Auto in a private
workspace and Ask for changes in a shared one. Computer access has its own
switch in the same workspace settings.

The organization can supply a starting mode through its
`defaultApprovalMode` metadata. Without that setting, a person starts in
Ask for changes in a private workspace and Ask every time in a shared
workspace. Scheduled and app-started turns start from Ask every time.
The workspace limit applies in all cases. Your role, the workspace's
links and access to each resource still apply.

| Built-in Workspace Chat action                                                                                                                                                                                                     | Read only | Ask every time | Ask for changes | Auto                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------- | --------------- | ----------------------------- |
| Read or look up workspace files, documents, sheets, slides, app code, revisions, app steps or access, Work and runs, memory, or linked sources                                                                                     | Run       | Run            | Run             | Run                           |
| Show a view, link to or follow Work in chat, offer a Work Item, hand the chat to a tedi, suggest moving a chat, or show a connection card                                                                                          | Run       | Run            | Run             | Run                           |
| Read the first page from a new public web domain in this conversation                                                                                                                                                              | Run       | Ask            | Run             | Run                           |
| Edit or create a workspace document, sheet or presentation, or create, comment on or accept a Work Item                                                                                                                            | Block     | Stage          | Stage           | Run                           |
| Rename, archive, restore, move, duplicate, pin or file a workspace file, rename a folder, save a chat attachment, rename, archive or restore an app, or rename or unlink a linked source                                           | Block     | Stage          | Stage           | Run                           |
| Create an app, grant it read-only access to workspace files, publish an app draft, register a disabled app schedule, run an app's write step, or write or roll back workspace memory                                               | Block     | Ask            | Ask             | Run                           |
| Edit, write or restore app source in a chat draft                                                                                                                                                                                  | Block     | Draft          | Draft           | Draft                         |
| Delete or remove content, delete a file for good, remove a folder, request a change in another organization, answer a Work request reserved for the person, save priorities the chat has not shown you, or review workspace memory | Block     | Ask            | Ask             | Ask                           |
| Set up a tedi, draft, run or archive a skill, change a goal, or record feedback on work, from your own private workspace                                                                                                           | Block     | Ask            | Ask             | Run                           |
| Invite, remove or change the role of a member, create a tedi, change which apps a tedi can use, its email addresses or when a skill runs, or edit or hand over a skill                                                             | Block     | Ask            | Ask             | Ask                           |
| Start, steer or stop a local Work run when the initiating person's access permits it                                                                                                                                               | Block     | Run            | Run             | Run                           |
| Read a computer in a private workspace                                                                                                                                                                                             | Run       | Run            | Run             | Run                           |
| Read a computer in a shared workspace                                                                                                                                                                                              | Ask       | Ask            | Ask             | Ask                           |
| Run a recognized read-only command on your own computer in a private workspace                                                                                                                                                     | Run       | Ask            | Run             | Run                           |
| Make a regular computer change, open a checkout or run another non-destructive computer command                                                                                                                                    | Block     | Ask            | Ask             | Run if machine policy permits |
| Close a checkout or run a destructive computer command                                                                                                                                                                             | Block     | Ask            | Ask             | Ask                           |
| Write to a connected account through `accounts.write`                                                                                                                                                                              | Block     | Ask            | Ask             | Ask                           |
| Call a tedi tool that sends, replies, forwards, posts publicly or moves money                                                                                                                                                      | Block     | Ask            | Ask             | Ask                           |

Opening a live terminal counts as a regular computer change. A tedi that has a
**Live terminals** grant from the computer's owner opens one without asking in
both asking modes. Typing into it always asks. See
[Let a tedi keep a terminal open](./mac-machine-tools.md#let-a-tedi-keep-a-terminal-open).

**Stage** groups eligible changes from a person's own message on a review
card. **Draft** edits an app's chat draft. Publishing it uses the separate
row above. A bounded removal from a versioned file the agent created in
the same conversation can run in Auto and can be undone through version
history. A person still confirms a chat move, enables an app schedule and
completes sign-in or consent.

The built-in tool groups and methods are:

- `outputs` lists, gets, reads or searches text, creates and revises files,
  renames, archives, restores, moves, duplicates, pins and files them in
  folders, lists and reads earlier versions, exports, and deletes an archived
  file for good. `documents`,
  `sheets` and `presentations` each read, replace and edit their content.
- `apps` lists apps, exposes code, file search, versions, access and
  available operations, runs read and write operations, creates apps and
  grants file reads, writes or restores draft source, publishes drafts,
  registers schedules, and renames, archives and restores apps.
- `resources` lists and proposes connections, lists and reads Drive files,
  saves a chat attachment to Files, and renames or unlinks sources. `accounts` lists and describes linked
  accounts and runs the available read and write tools. Account access rules
  can also hold a read.
- `work` lists items, projects, runs and requests, reads item and run
  details, reports runner and factory health, links and offers items,
  creates, comments on and accepts items, responds to requests, and starts,
  messages and stops runs.
- `memory` reads, lists, shows history, writes, reviews and rolls back
  workspace memory. `person.memory` looks up the sender's memory.
  `views.show` displays a view. `chat` hands off to a tedi, lists move
  destinations and proposes a move. `web.fetch` reads a public page.
- `tedi.list` and `tedi.describe` show the answering tedi's current tool
  catalog. `tedi.call` runs one of those tools. Read only permits tools
  marked read-only. In the asking modes, its browser and reminder tools
  ask. Other tools use the tedi's own access and approval rules.
- `machine.list` lists available computers and their tools. `machine.call`
  runs a listed tool. `machine.read` reads a previous call. Reading the
  output of or stopping an existing command checks who started it.

Tedix defines the action classes and decisions in product code. The chat
selection, workspace limit, organization default, and connected-account and
computer permissions are configuration. See
[What an agent may do and who approves](./workers-and-governance.md).

## Stopping a reply

Stop ends the agent's reply; an action that is already running finishes
first, and nothing after it starts. Your message and every step the agent
already finished stay in the conversation, including changes it made, so
the agent can see them next time. The same holds when a reply fails or is
cut off by a restart. Choose **Continue** under a stopped or cut-off reply
to let the agent pick up from there; it checks what already happened before
repeating a change.

## What self-hosting needs

Your organization's workspaces run on the same installation as Tedix OS.
A self-hosted installation needs:

- the Cloudflare products its installation manifest declares — the paid
  Workers plan covers what workspaces use; see
  [Self-hosting and the managed service boundary](./self-hosted-boundary.md);
- a region for workspace objects, set by the installation
  (`DO_JURISDICTION`; Tedix Cloud uses `eu`);
- a configured Azure OpenAI deployment and an authenticated AI Gateway for
  workspace chat. The model selector offers only the configured deployment;
  reliable cost estimates are not available.

Locally, `bun run-local` gives you workspaces with their data on your own
machine and no account. Answers need model calls; add
`--inference --workers-ai-account=<account-id>` as in
[Getting started](./getting-started.md).
