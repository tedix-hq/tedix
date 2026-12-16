---
sidebar:
  order: 34
title: "Read the Office app"
topic: "Platform"
resource_type: guide
description: "Use the Office app in Tedix OS to see which requests your agents sent today, which ones were answered for you, what needs you, and what your notebook teaches every session."
summary: "What a knock is, how to read today's totals, what Live sessions, What happened and the notebook show, and what to do when something needs you"
read_when:
  - Opening the Office app and wanting to know what its numbers mean
  - Seeing "Needs you" on Office and deciding what to do next
  - Checking what your agents learned from your corrections
visibility: public
---

# Read the Office app

Office is a built-in app in your organization's Tedix OS. It gives you one
page to see what your agents asked today, what was handled without you, and
what is waiting for your OK. Its page title is **For you**.

To open it, choose **Files → Apps** and then **Open app** on **Office**. If
you do not see Office, an owner or admin has not installed it for your
organization. See [Build a workspace app](./build-a-workspace-app.md).

## What a knock is

A knock is a request from an agent. An agent is an AI assistant that can use
tools to carry out tasks. When a session or a tedi finishes a turn and
something may need a person, it knocks. Office calls these knocks **requests**.

Suppose an agent drafts a reply to a buyer's question on Reddit. That is one
knock. A tedi that knows how you usually answer may send the routine reply
itself. A knock that looks risky comes to you with the draft to check. A
status update that asks nothing of you is marked **Update, nothing needed**.

Office only shows knocks from today, in your local time. Unattended sessions
and context checks do not create knocks.

## Read the top line

The sentence under **For you** sums up the day:

- **Quiet so far: no requests today.** Nothing has knocked yet.
- **Nothing needs you. 3 of today's 5 requests were answered for you.** All
  handled.
- **2 things need you. 3 of today's 5 requests were answered for you.** Two
  items wait for you.

## Needs you and Answered for you

The first two sections sort today's knocks:

- **Needs you** lists the important requests and the replies waiting for your
  OK, newest first. An **Important** badge marks the urgent ones. The line
  under each title says what happened, such as **Important, brought to you**
  or **Alex wrote a reply for you to check**, and when. If it says **You
  answered**, the answer reached the session (or is still on its way, which
  the line also says).
- **Answered for you** lists routine requests your tedis replied to the way
  you would. They are grouped by the tedi that wrote the reply, with a count
  on each group.

Each title opens the full request. Office shows up to 12 of today's knocks
in these lists. Every open important request still appears under **Needs
you**, even if it arrived earlier.

## Read today's totals

Four tiles sit below the lists:

| Tile                 | What it counts                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| **Requests today**   | Knocks since midnight. A **+** after the number means there are more than Office loaded.          |
| **Answered for you** | Replies a tedi sent for you today without waiting for you.                                        |
| **Needs you**        | Important requests that are open right now. Choose the tile to open them in **Work → Needs you**. |
| **You corrected**    | Replies today that you edited, replaced or overrode.                                              |

A correction is not a failure. It is how your agents learn: see the notebook
below.

The line under the tiles reads like **Health: 14 turns · 6 drafts · 9 lessons
today**. It counts the agent turns Office captured, the replies drafted and the
notebook lines added. If it says **No agent turns captured today**, check that
your sessions are connected before you trust a quiet day. See
[Troubleshoot a CLI connection or a task](./troubleshooting.md).

## Live sessions

**Live sessions** shows who is working right now:

- **Sessions:** for each agent host, such as Claude Code or Codex, how many
  sessions are active (something happened in the last 15 minutes) and how many
  are idle (quiet for up to 12 hours). If you see **Agent sessions are
  unavailable for this account**, your account cannot read sessions, and the
  count stays out.
- **Tedis:** one avatar per tedi. A ringed avatar was active in the last 15
  minutes. A faded one was not. Hover over an avatar to see when it was last
  active.
- The small bar chart in the header shows requests per hour over the last 24
  hours.

## What happened

Open **What happened** to see the last 24 hours of reports, newest first, in
your local time. It combines agent hook reports, host agent reports, reply
receipts and Work events. Repeated reports from one session are combined into
one row with a count. Use **Sources**, **Hosts** and **Outcomes** to narrow the
list.

Read each outcome as a report, not a verdict. **Observed** means Tedix saw the
report. It does not prove the work was finished or correct. **Unknown** means
Tedix cannot confirm what happened, such as a reply that is saved but not yet
picked up by its session. A quiet list does not prove a session is offline.

**Decision context**, just above it, is collapsed by default. It shows how
quickly you decide and what Tedix learned from your choices this week.

## Leaderboard

The **Leaderboard** ranks your tedis by replies that **stood**: sent for you
and not overridden, or accepted as written. Switch between **This week** and
**Today**. Volume alone does not count. The **Coach** row is you, with the
number of corrections that became notebook lines.

## The notebook

The notebook has a title like **How Maya works**. Every session reads it
before it starts, so what you teach once reaches your agents every time.

Lines are grouped by subject: **Git**, **Deploys**, **Work**, **Agents** and
**Answers**. Each line may say how many replies it was learned from and carry
a **New today** badge. An empty notebook says **The notebook is empty**. Lines
appear after you correct a session.

## Support and Your requests

**Support** lists the support tickets you reported, with their status and the
latest public update. If you can review the support queue, a button switches
between **My tickets** and **Review support queue**.

**Your requests** appears if your account can read sessions. It lists what
you asked your agent sessions, so nothing gets lost. Only you see it. Filter
by **Open**, **Needs you**, **Closed** or **All**. For how it fills up, see
[Track agent sessions by project](./sessions-per-project.md).

## When something needs you

1. Look at **Needs you** first, or choose the **Needs you** tile.
2. Choose the title to open the request. Read what is asked and who asked.
3. Answer it, or check and send the draft a tedi wrote. If your reply fixes
   what the tedi wrote, that correction goes into the notebook.
4. Return to Office. The count drops and the line under the item shows
   whether your answer reached the session.

Approvals, questions and proposed work have more options, such as snooze. See
[Answer what needs you](./needs-you.md) and
[Work through the Decision deck](./decision-deck.md). A request for your
consent or sign-in always needs you.

## When a section does not load

A section that cannot load shows **Couldn't load** with the name of what failed
and a **Retry** button. The other sections stay usable. Office does not show
zero in place of data it could not read.
