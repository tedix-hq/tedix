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

Workspaces belong to the organization. A workspace still links to Work
projects, carries installed apps and connected resources, and a tedi can
work inside one as a guest under its own name and permissions. The things a
workspace does not own — the organization's Home conversation, its Work
board, the directory of workspaces — stay in the organization's shared
store.

## Ask a workspace something

Open a workspace in Tedix OS and use its chat. An agent connected to your
organization can ask the same workspace through its workspace tools.

Use **Workspace resources** beside the message box to select up to five
native documents, sheets or presentations for your next message. You can
remove a selection before sending. The workspace checks access again when
you send and includes the saved contents, up to 64 KB in total. The message
records the selected file names and revision numbers; opening a file shows
its current version. The conversation retains the contents used for that turn.

Uploading a file saves it to the workspace but does not attach its bytes to
your message. Workspace chat cannot yet read uploaded file bytes, videos or
connected-source content through this selector. Selecting an unsupported or
unavailable file shows an error and does not start a turn. Your message and
file selections remain editable so you can remove the file and try again.
Use a native file containing the material you want the workspace to read.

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

When you send a message, the workspace's agent answers in steps:

1. It reads your message and decides what it needs: the workspace's
   documents, its apps, its connected resources, or the Work items of the
   projects the workspace is linked to.
2. For each step it writes a small program that runs inside the workspace.
   The program cannot reach the network; the only things it can call are
   this workspace's own data and tools.
3. Every call is checked before it runs. Reads just run. A change is
   recorded, and when policy says a person must decide, the call waits for
   approval.
4. You watch the steps as they happen, then read the answer. The exchange
   is saved as a turn you can read back later.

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

Reads never ask. Sign-in, consent and the other steps reserved for a person
stay with the person, as everywhere in Tedix; see
[What an AI assistant may do and who says yes](./workers-and-governance.md).

## Stopping a reply

Stop ends the agent's reply; an action that is already running finishes
first, and nothing after it starts. Your message and every step the agent
already finished stay in the conversation, including changes it made, so
the agent can see them next time. The same holds when a reply fails or is
cut off by a restart. Choose **Continue** under a stopped or cut-off reply
to let the agent pick up from there; it checks what already happened before
repeating a change.

## What self-hosting needs

Workspaces are part of the tenant product, not an add-on: the same
installation that serves Tedix OS hosts them. An installation needs:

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
