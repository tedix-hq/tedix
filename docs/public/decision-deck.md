---
sidebar:
  order: 33
title: "Work through the Decision deck"
topic: "Platform"
resource_type: guide
description: "Use the Decisions app in Tedix OS to read one decision card at a time, answer it, put it off or hand it to an agent, and find where your answer is recorded."
summary: "How decisions reach the Decision deck, how to read a card, how to decide, defer or hand one off, and where the answer is recorded"
read_when:
  - An agent has asked you for a decision and you want to answer it in the Decisions app
  - Finding an answer you already gave
visibility: public
---

# Work through the Decision deck

The Decision deck is the **Decisions** app in your organization's Tedix OS. It
shows the requests that are waiting for you one card at a time, so you can
work through a short batch and get back to your day.

To open it, choose **Open Decisions** on Home or in the [Inbox](./inbox.md), or
open **Work → Needs you** and choose **Decisions** in the menu at the top
right. If Work asks you to choose a Decisions app, an owner or admin needs to
install one. See [Decisions in the workspace app
guide](./build-a-workspace-app.md#decisions). For approvals, questions and
proposed work, see [Answer what needs you](./needs-you.md).

## How decisions arrive

An agent, a teammate or a scheduled task creates a request when it needs a
person to choose. Tedix puts it on the deck of the person it is addressed to
and counts it next to **Work** in the sidebar. A card can be a question, an
approval for a specific action, a draft that is written but not yet sent, or a
review from a factory.

Nothing is sent or started just because a card appears. Until you answer, the
card stays open.

The deck puts urgent and recent cards first. A card that has waited two weeks
or longer follows the newer ones, unless its deadline is near or running work
waits for it. The line above each card says why it is there, such as a due date
or "Needs your sign-off". Proposed work that only misses details is not a
decision yet: it is listed as one group under the card, for example "6
proposals are missing details", and is not counted among the decisions.
The deck also learns from
your choices; see [Check what the deck has learned](#check-what-the-deck-has-learned).

## Choose what you see

The toolbar at the top of the deck has three views:

- **For you** is the queue to work through, one card at a time.
- **Everything waiting** lists every card that is still waiting, with the cost
  of waiting for each. Open one to answer it in **For you**.
- **Decision history** shows cards that are already settled.

In **For you**, **Priority** opens a two-week strip of deadlines. It also
filters the queue by **Today**, **This week** or **Whenever**. **Find a
decision** searches. **Kind** narrows the queue to **Send**, **Decide**,
**Approve draft**, **Answer**, **Consent** or **Drafted, not sent**.
**Project** and **Urgency** (**Needs you now** or **Can wait**) narrow it
further. If your organization has added examples, **Try examples** appears
too. Choices there stay in the preview and never approve work.

## Read a card

A card shows, from top to bottom:

1. **Who asked.** The asker's name, where it came from (for example a
   project) and how long ago, then the request as a short headline.
   If that headline would not say what is being decided, the card shows the
   task's title and the original question in full instead.
2. **What happens.** One or two sentences on what your answer does. When there
   are several answers, **What each choice does** lists the result of each.
3. **Undo** and **If wrong.** How easy the answer is to take back and what is
   at stake if it is wrong. An answer that is hard to undo asks you to confirm.
4. **Context.** The asker's advice and the background, such as the thread or
   record the request is about.
5. **The answers.** One button for each answer. The filled button is the
   recommended one. **More actions** (the three-dot button) holds everything
   that is not an answer, such as putting the card off.
6. **Details for agents.** The asker's full text, for checking exactly what an
   agent was told.

Above the card, a counter such as "1 of 36" shows your place. Use the arrow
buttons, or the left and right arrow keys, to move between cards. Moving
between cards saves nothing.

Open **More actions** (the three-dot button) and choose **Why am I seeing
this** to open the **Decision context** panel. It explains why the card
reached you, shows its **Versions**, and has a **Your decisions** section. Choose
**Done** to close it.

## Decide

Choose the button that matches your decision. Hover over a button to see its
shortcut: **Y** to approve and **N** to decline.

- **A question with a text box.** Pick a suggested answer or write your own,
  then send it.
- **Change…** (under **More actions**, shortcut **E**) opens the draft so you can edit it. Choose **Save
  changes** to answer with your edit, or **Preview** to go back. On a card
  without a draft, **Change…** lets you write what the asker should change.
- **Confirm decision.** If a dialog appears, read what the choice does, then
  choose **Confirm** to go ahead or **Go back** to leave the card open.
- **Something changed since this was asked.** The asker added a newer note
  after the card was written. Read it, then choose **Save with the latest
  version**.

When you choose, Tedix shows **Decision saved**, saves your answer and moves
to the next card. When the batch is done the deck says so and shows what is
left.

Choose **This card is not useful…** from **More actions** if the card should not be on your
deck at all. Tedix asks why, with reasons such as **Already decided**,
**Expired**, **Duplicate** and **Not for me**, and uses your answer to rank
future cards. This is separate from a card's own **Not useful** answer, which
is one of the choices the asker offered. To tell the asker what
to change, choose **Give feedback** and add a note before you answer.

## Put one off

Both choices are under **More actions**.

- **Not now** (shortcut **L**) skips the card for this visit. It stays open and
  comes back the next time you open Decisions.
- **Snooze until tomorrow** or **Snooze until…**, on a card that offers it,
  removes the card until tomorrow morning or a date and time you pick.

Neither one tells the asker anything. Use a decline if your answer is no.

## Hand one off

You do not have to decide every card yourself. Two choices under **More
actions**, when a card offers them, pass the card on:

- **Decide for me** (shortcut **D**) answers with the recommended choice. In
  **Card settings** (under **More actions**), choose how it behaves:
  **Always ask**, **Suggest** or **Auto when sure**. **Auto when sure** picks
  the recommended answer of an easy-to-undo card after five seconds and shows
  a **Stop** button first. It never picks an answer that sends something or
  acts on a task.
- **Let the CTO tedi decide**, on an eligible question, gives it to the agent
  your organization has set up for routine decisions. That agent answers in
  its own name. Requests for your consent or sign-in still need you.

## Where the result is recorded

Your answer is saved with the request, and Tedix sends it back to the agent
that asked. The agent then takes the next step its permissions allow and
records it on the linked Work Item.

- Open **Decision history** to see settled cards. Each shows its outcome and
  links to its supporting record, such as the project and the request itself.
- Open the Work Item to see what the agent did afterwards, such as the message
  it sent. A saved answer does not prove the agent acted on it.
- Cards you removed with **This card is not useful…** show as **Not needed**, with your reason.

## Check what the deck has learned

At the bottom of the **Decision context** panel, **Your decisions** says
whether your recent choices favour a kind of recommendation. Open **Stats and
learned rules** to see your decision times, what the deck learned today, and
any rules it made from cards you marked as not useful. You can remove a rule there.

## Keyboard shortcuts

| Key            | What it does           |
| -------------- | ---------------------- |
| **Y**          | Approve                |
| **N**          | Decline                |
| **E**          | Change…                |
| **L**          | Not now                |
| **D**          | Decide for me          |
| **→** or **J** | Next card              |
| **←** or **K** | Previous card          |
| **I**          | Open the context panel |
| **?**          | Show all shortcuts     |

Shortcuts work when the cursor is not in a text box.
