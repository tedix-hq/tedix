---
sidebar:
  order: 33
title: "Use Brain to see what your agents know"
topic: "Working with agents"
resource_type: guide
description: "See what Tedix remembers, where it came from and who can read it, correct or delete it, and choose whether chats are learned from."
summary: "A guide for members using Brain in Tedix OS"
read_when:
  - Checking what your organization's agents have learned
  - Asking Brain a question and reading its citations
  - Correcting or deleting something Tedix remembers
  - Stopping a workspace's chats from being learned from
visibility: public
---

# Use Brain to see what your agents know

Open **Brain** in Tedix OS (`/brain`) to see what your organization's agents
have learned. Brain keeps the **facts** that agents recorded while they worked,
the **rules** your team wrote for them, and the **shared knowledge** that tedis
(your organization's named agents) use across tasks. Each fact points back to
where it came from, so you can check it before you rely on it.

A fact is one short statement that an agent kept, such as a customer's delivery
window or a step that fixed a recurring error. Brain is a record of what agents
kept. It does not prove that a fact is true.

## What Brain shows

The top of the page summarizes the whole organization, as of now:

- **Facts** and **Connections**: how many facts Brain holds and how they link.
- **Topics** and **Average confidence**: how the facts group and how sure the
  agents were.
- **Open questions**, **To review**, **Conflicts** and **To explore**: facts or
  gaps that need attention. Select a tile to open its tab. **To review** counts
  facts that have not been used recently, and says **Nothing to review** when
  there are none.

Below the summary, **How proven the facts are** counts facts in three stages:
**New** (still being checked), **In use**, and **Proven** (high confidence and
used often). **Where memory comes from** shows what your tedi learned from,
such as chats, skill runs or documents, and how many of those facts are still
kept, looked up and used in decisions.

## What Tedix remembers

Tedix keeps three kinds of memory:

- **Facts and decisions a tedi keeps.** While it works, a tedi can keep a short
  statement it learned, or a decision and its reason. You find them in Brain.
- **Notes of a workspace.** Decisions people made in its chats, for everyone who
  works there. You find them in a chat under **Catch up**, then **Memory**.
- **Rules.** What your team wrote down for its tedis, under **Rules** in Brain.

Open a fact to see its full text and:

- **Where it came from**: a chat, a task, an email, a schedule or a workflow
  run, with its date. If you can open that chat or task, there is a link to it.
- **Who can read it.**
- Related facts and **Earlier versions**. A fact without any shows **No history
  for this fact**.

## See what Tedix knows about you

Open **Settings**, then **What Tedix knows**. Only you can see this
page. It shows:

- **Your priorities:** what you said matters most now, with the date you
  confirmed it. You can edit or remove it.
- **Learned from your chats:** facts from your private workspaces and from your
  personal tedi. Under each one, choose **Correct or delete**.
- **Notes your personal tedi carries:** a link to what it reads in every chat
  with you.
- **Where agents learn from you:** the learning setting of each of your private
  workspaces.

Facts from tasks and shared work are in **Brain**, tab **What we know**. In a
chat only you can open, you can also ask "What are my priorities?".

## Who can see it

- **From a chat:** only people who can open that chat. Owners and admins get no
  exception.
- **From your personal tedi:** only you.
- **From a task or another shared source:** people in your organization.

The numbers at the top of the page count every fact in the organization,
including facts from chats you cannot open. The list shows only what you can
read, so it can be shorter.

## Correct or delete a fact

You can change what was learned in a chat you can open and what your personal
tedi learned. Only an owner or admin can change a fact the whole organization
uses. For anything else, tell an owner or admin which fact it is and in which
tab it appears.

- **Correct** replaces the words and erases the earlier ones. Tedis use yours
  from then on, and a tedi does not go back to the earlier ones by itself.
- **Delete** erases the words and their earlier versions. No tedi uses them
  again, and this cannot be undone. The chat or task the fact came from stays,
  and so do decisions and notes that mention it: delete those separately. The
  same sentence is not learned again, but if somebody says it in other words,
  Tedix can learn it again.

A summary of several facts changes when its facts change, so correct or delete
those.

If a tedi changed a fact and the earlier text was better, open **Earlier
versions** and choose **Restore version**.

After you change a fact, ask the question again to check the new answer.

## Choose whether chats are learned from

In a workspace you manage, open a chat, choose **Catch up**, then **Memory**. On
a phone, **Catch up** is in the chat's **⋯** menu. **How this workspace learns**
has three settings:

- **Ask me first:** tedis suggest notes, and a note is used only after you
  approve it.
- **Automatically:** tedis save notes from finished tasks and the decisions you
  state.
- **Off:** nothing new is remembered from this workspace's chats, neither as a
  note nor by a tedi that answers there.

What was already kept stays until you delete it.

A tedi keeps facts of its own only from a workspace that nobody but you can
open. It keeps nothing from a chat in which it read one of your personal
accounts, such as your mailbox, or your private memory.

To keep a single chat out, [start it without
memory](./chat.md#start-a-chat-without-memory). It reads nothing Tedix remembers
either.

## Rules

Your organization's **Rules** tab holds rules you write in plain words. A rule's
details list the source quotes an agent cited for it. If none were recorded,
Brain says **No source quotes recorded.** A team rule from a member or an
agent waits for an owner or admin to approve it. So does a team rule
that Tedix learns from recorded answers, unless people gave all of those answers
in Tedix OS themselves. When an owner or admin asks for a team rule in their own
chat and approves the card that shows its text, that is the approval: the rule
is in use at once. If a member or an agent changes the text of a team rule in use,
the current text stays in use until an owner or admin chooses **Approve new
text**. New triggers, the files, commands and words that bring a
rule up, wait the same way until they choose **Approve new triggers**. Only an owner or admin can retire a team rule.
**Restore** brings a retired rule back. A personal
rule applies only to you.

Proposed text or triggers that were overwritten or withdrawn before approval
stay under **Replaced or withdrawn proposals** in the rule's details.

A rule marked **held** was learned from decisions that no longer support it, so
agents do not get it. To use it again with the same text, an owner or admin
chooses **Bring back unchanged**. For a personal rule, you choose it yourself.

## Ask Brain a question

1. Open **Brain**. At the top, type your question in **Ask memory**. For
   example: _What is our return window for wholesale orders?_
2. Select **Ask**. Brain shows **Looking for an answer…** while it searches.
3. Read the answer. If Brain has no evidence, it says **Memory doesn’t have
   enough evidence to answer.** Ask a narrower question or check the
   **Knowledge** tab yourself.

Questions are limited to 2,000 characters.

## Read the citations

Brain also answers from recorded decisions, so you can ask _Which desks did we
choose?_ It finds a decision by the words in the decision itself, not in its
reason.

Under the answer, **Sources** lists each fact and decision the answer relies
on. Before you act on an answer:

1. Select a source to open it in **What we know** or **Decisions**.
2. Check that it says what the answer says, and read its history or reason.
3. If a fact is old or wrong, [correct or delete it](#correct-or-delete-a-fact)
   before you rely on the answer again.

An answer with no sources is a plain reply, not a sourced one.

## Browse and filter facts

Brain's tabs group facts by what you need:

| Tab                 | Use it to                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **What we know**    | Read facts and their details. Search, filter by topic, source, or confidence, and sort by newest or confidence.      |
| **Rules**           | Read, add, edit, retire, or restore team and personal rules.                                                         |
| **Knowledge**       | Read the knowledge entries built from several facts. Each entry lists its source fact IDs.                           |
| **Decisions**       | Read decisions that agents recorded and what came of them.                                                           |
| **Conflicts**       | See facts that disagree with each other.                                                                             |
| **Open questions**  | See gaps where agents lacked an answer.                                                                              |
| **Not used lately** | Review facts that have not been retrieved recently.                                                                  |
| **To explore**      | See what Brain plans to examine next.                                                                                |
| **Health**          | See the health checks that flag problems, and select **Why do we believe this?** for the reasoning behind a finding. |

Select a row to open its details in a side panel.

## Read Brain from the CLI

Use the [Tedix CLI](./cli.md) to inspect memory and the capability map for your
organization. Square brackets indicate optional flags. Use `--json` for
machine-readable output.

| Memory command                                      | What it shows                                             |
| --------------------------------------------------- | --------------------------------------------------------- |
| `tedix memory domains [--json]`                     | The organization's memory domains.                        |
| `tedix memory health [--json]`                      | Brain health findings, with counts and sample facts.      |
| `tedix memory revisions [--limit <1–100>] [--json]` | Recorded memory changes, newest first. The default is 20. |
| `tedix memory expertise "<topic>" [--json]`         | People and tedis who may know about a topic, and why.     |
| `tedix memory similar <decision-id> [--json]`       | Past decisions that share evidence, and their outcomes.   |

To save revision history to a file, use
`tedix memory export (--workspace <id> | --tedi <id-or-slug>) -o <file> [--json]`.
Choose one target. Use `-o` or `--out` to name the file. The file contains one
JSON revision per line; `--json` formats the export summary. Workspace exports
require workspace admin access, and tedi exports require tedi edit access.
Here `--workspace` names the export target; use `-w` before `memory` to select
your login profile.

| Capability command                     | What it shows                                                            |
| -------------------------------------- | ------------------------------------------------------------------------ |
| `tedix capabilities tree [--json]`     | The organization's capability hierarchy.                                 |
| `tedix capabilities coverage [--json]` | Counts of skills, tedis, objectives, and apps linked to each capability. |
| `tedix capabilities unmapped [--json]` | Organization skills and active objectives without a capability link.     |

## Fix a duplicate name

When Brain finds two names for the same person or thing, it lists them under
**Suggested changes to entities**. Write a note, then select **Accept** or
**Reject**. The note is required.

## Know the limits

- Brain shows what agents recorded. If a source was never recorded, Brain
  cannot check it for you.
- Confidence is the agent's own estimate. Treat a low score as a reason to
  check the source.
- Brain changes as new work finishes. A count you read today may differ later,
  and the summary shows its own timing.
- Your permissions decide what you can change. If an action is missing for you,
  the page does not offer it.

## Related guides

- [Answer what needs you](./needs-you.md) for requests that wait for your
  decision.
- [Manage tedis on the Team page](./team.md) for tedi settings and permissions.
- [What an agent may do and who approves](./workers-and-governance.md).
