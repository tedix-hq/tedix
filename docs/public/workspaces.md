---
sidebar:
  order: 36
title: "Workspaces"
topic: "Platform"
resource_type: guide
description: "What a workspace is, what happens when you ask it something, what it records and how approvals appear."
summary: "A guide to workspaces: what they hold, the agent that works in them, their records and approvals"
read_when:
  - Operating workspaces for an organization
  - Understanding what a workspace records and where its approvals appear
visibility: public
---

# Workspaces

A workspace keeps one line of work together: its chats, documents, sheets,
slides, apps and memory. Agents that work in it can use what is there.

Its documents, sheets and slides also appear in [Files](./files.md), where you
can open, version, share and export them.

To make one, open **Workspaces**, choose **New workspace**, give it a name and
decide who can open it. You can change its name, icon and default agent later
under **Workspace actions → Edit workspace**.

## Ask a workspace something

Open a workspace in Tedix OS and use its chat. An agent connected to your
organization can ask the same workspace through its workspace tools.

To give the agent a file, select **Add files** below the text. Pick a file of
this workspace, choose **Browse all files** to see more, or choose **Upload
files** to add some from your device. A message can carry up to 100 files.
Uploads are saved in this workspace chat.

The agent gets the text of a document, sheet, PDF, Word, PowerPoint or plain-text
file. Of a long file it gets the first lines and reads the rest when it needs
it. If a file cannot be used, Tedix says so and keeps your message, so you can
remove the file and send again.

Ask for a fact in a PDF and the agent is told to name the page it is on, as a
link such as **page 12**. Select the link to open the PDF at that page. If the
file does not say what you asked, the agent is told to say so. It reads PDFs of
up to 16 MiB whose text you can select. It cannot read a scan, and the chat
names such a file before you send.

The workspace agent can also create apps and suggest changes to them for your
review. In a conversation you start, it can read your linked accounts and
suggest changes there. Those changes always wait for approval, including in
Auto. The card shows the account and exactly what will be sent; **Deny** sends
nothing. For a personal account only its owner can approve. For a shared account
it takes someone with build or owner access.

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

You can watch each step while the agent works, then read the answer. Reading
usually happens at once. Whether a change waits for you depends on the
[approval mode](#workspace-chat-approval-modes).

## Manage your team from a chat

In a private workspace nobody else can open, the workspace agent or a tedi can
look up members, tedis, skills, app assignments, goals and feedback for you,
and change them when you ask. For example, "Invite sam@example.com as a
member" or "Draft a skill from what we just did and give it to Finance".

Your own personal tedi does not count as someone else, so linking one of its
skills keeps the workspace private. Linking a skill that runs on an organization
tedi adds that tedi, and the Workspaces list then says **Shared**. Unlinking the
last of its skills removes it again.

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

### See what changed since the last run

Each result of a task starts with what changed since the last run that
succeeded. This suits a weekly price or stock check:

- **Tables** are compared row by row. The first column names the row. You see
  new rows, changed values with the earlier value, and rows that are gone.
  Text around a table is not compared.
- **Text with headings** is compared section by section, with the earlier text
  of a changed or removed section.
- Anything else says it **can't be compared** and why: no table or headings, a
  table with different columns, or two rows or headings with the same name.

Ask for a table with the same columns every time to get the clearest result. A
failed or stopped run says so and compares nothing; the next successful run is
compared with the last successful one. Trial runs are never used as the earlier
result.

For a repeating task, turn on **Notify me only when something changed** when
you create or edit it under **Automations** in Chat details, or ask the agent.
A result with no changes is still saved in the chat, but does not mark the chat
unread or bring it back after you settled or snoozed it. Failed runs, approval
requests and results that can't be compared still reach you.

## Connect a Drive file or folder

1. In the workspace's **Files** panel, choose **Overview**, then **Add source**.
2. Choose your Google Drive account and enter the file's or folder's ID from
   Drive. See [Attach a resource](./workspace-resources.md#attach-a-resource).
3. Choose **Read-only** (the default) or **Read and write**. This cannot give
   Tedix more access than your Google account allows, and changes still wait for
   approval.

Then ask in the workspace chat, for example "What is in the Suppliers folder?"
The agent sees the folder's own files. Attach a subfolder separately to include
it, and attach a file directly instead of a shortcut to it.

Only you can have your personal Drive read, in a chat you start. A shared Drive
account follows the organization's access settings. What the agent reads may
appear in the saved conversation.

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
the agent continues where it stopped, also hours later; Deny stops that
action, and the agent does not retry it. If you write something else first,
the agent answers you and the card stays open. After a day without a decision
the agent ends its answer, and the card still waits for you. The decision is
recorded with the name of who made it.

## Workspace Chat approval modes

Open **Chat settings → Approval mode** under the message box to pick how
often your own chat turns ask. People with build access can set the
workspace limit under **Workspace actions → Edit workspace → Most freedom
members may give the agent**. The initial limit is Auto in a private
workspace and Ask for changes in a shared one. Computer access has its own
switch in the same workspace settings.

Unless your organization sets another starting mode, you start in Auto, up to
the workspace limit: Auto in a private workspace and Ask for changes in a shared
one whose limit nobody raised. Scheduled and app-started runs start from Ask
every time. The workspace limit applies in all
cases. Your role, the workspace's links and access to each resource still apply.

| What the agent wants to do                                                                                                                                                                                                                      | Read only | Ask every time | Ask for changes | Auto                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------- | --------------- | ----------------------------- |
| Read or look up workspace files, documents, sheets, slides, app code, revisions, app steps or access, Work and runs, memory, or linked sources                                                                                                  | Run       | Run            | Run             | Run                           |
| Show a view, link to or follow Work in chat, offer a Work Item, hand the chat to a tedi, suggest moving a chat, or show a connection card                                                                                                       | Run       | Run            | Run             | Run                           |
| Read the first page from a new public web domain in this conversation                                                                                                                                                                           | Run       | Ask            | Run             | Run                           |
| Edit or create a workspace document, sheet or presentation, or create, comment on or accept a Work Item                                                                                                                                         | Block     | Stage          | Stage           | Run                           |
| Rename, archive, restore, move, duplicate, pin or file a workspace file, rename a folder, save a chat attachment, rename, archive or restore an app, or rename or unlink a linked source                                                        | Block     | Stage          | Stage           | Run                           |
| Create an app, grant it read-only access to workspace files, publish an app draft, share a file, app or folder with a person, register a disabled app schedule, run an app's write step, or write or roll back workspace memory                 | Block     | Ask            | Ask             | Run                           |
| Edit, write or restore app source in a chat draft                                                                                                                                                                                               | Block     | Draft          | Draft           | Draft                         |
| Delete or remove content, delete a file or workspace for good, remove a folder, request a change in another organization, answer a Work request reserved for the person, save priorities the chat has not shown you, or review workspace memory | Block     | Ask            | Ask             | Ask                           |
| Set up a tedi, draft, run or archive a skill, change a goal, or record feedback on work, from your own private workspace                                                                                                                        | Block     | Ask            | Ask             | Run                           |
| Invite, remove or change the role of a member, take away a person's access to a file, app or folder, create a tedi, change which apps a tedi can use, its email addresses or when a skill runs, or edit or hand over a skill                    | Block     | Ask            | Ask             | Ask                           |
| Start, steer or stop a local Work run when the initiating person's access permits it                                                                                                                                                            | Block     | Run            | Run             | Run                           |
| Read a computer in a private workspace                                                                                                                                                                                                          | Run       | Run            | Run             | Run                           |
| Read a computer in a shared workspace                                                                                                                                                                                                           | Ask       | Ask            | Ask             | Ask                           |
| Run a recognized read-only command on your own computer in a private workspace                                                                                                                                                                  | Run       | Ask            | Run             | Run                           |
| Make a regular computer change, open a checkout or run another non-destructive computer command                                                                                                                                                 | Block     | Ask            | Ask             | Run if machine policy permits |
| Close a checkout or run a destructive computer command                                                                                                                                                                                          | Block     | Ask            | Ask             | Ask                           |
| Change something in a connected account                                                                                                                                                                                                         | Block     | Ask            | Ask             | Ask                           |
| Call a tedi tool that sends, replies, forwards, posts publicly or moves money                                                                                                                                                                   | Block     | Ask            | Ask             | Ask                           |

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

For the permissions behind these modes, see
[What an agent may do and who approves](./workers-and-governance.md).

## Stopping a reply

Stop ends the agent's reply; an action that is already running finishes
first, and nothing after it starts. Your message and every step the agent
already finished stay in the conversation, including changes it made, so
the agent can see them next time. The same holds when a reply fails or is
cut off by a restart. Choose **Continue** under a stopped or cut-off reply
to let the agent pick up from there; it checks what already happened before
repeating a change.

## If you run Tedix yourself

Workspaces run on the same installation as Tedix OS. For what that needs, see
[Installation manifests](./installation-manifests.md) and
[Self-hosting and the managed service boundary](./self-hosted-boundary.md).
Chat answers also need your own Azure OpenAI deployment and a Cloudflare AI
Gateway. To try workspaces on your own computer, follow
[Getting started](./getting-started.md).
