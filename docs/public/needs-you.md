---
sidebar:
  order: 32
title: "Answer what needs you"
topic: "Platform"
resource_type: guide
description: "Use Needs you in Tedix OS to answer questions, review approvals, snooze a card or hand a decision to your organization's agent."
summary: "What waits for you in Work, how to respond, and where to check what happened next"
read_when:
  - An agent is waiting for your decision
  - Finding a request again from the Inbox
  - Naming a teammate to answer while you are away
visibility: public
---

# Answer what needs you

Open **Work → Needs you** (`/work?tab=needs-you`) in your organization's
Tedix OS. **Everything** lists what is waiting for you. Open a title under
**What**, or use the **Show** filter to focus on one kind of request:

- **Decisions:** Choose a next step or review a result from scheduled work.
  This view shows decision cards.
- **Approvals:** Review a specific action an agent wants to take, or a
  request to start work that requires approval. Check what you would allow
  before you approve or decline.
- **Questions:** An agent or teammate needs information from you. Start with
  **Assigned to me** and open the question.
- **Proposed work:** Owners and admins review suggested tasks before anyone
  starts them. They can accept a proposal and say what done looks like,
  decline it, mark it as a duplicate or snooze it.

If you are a member, you see the requests addressed to you. You can also read
proposed work; an owner or admin decides on it. A request that says **Only they
can answer it** is meant for the person it names.

Tasks assigned to you are under **Your tasks** on **Home**, the next due first.
Choose **Due in the team** there to see everyone's tasks that are overdue or due
in the next seven days. You can also set this in **Work → Planned**, under
**Filters → Due date**, and add an owner to see one person's week.

If you see **Nothing needs you**, open **Accepted** to see work that's
already moving.

## See what is running and stuck

**Right now**, above the tabs in **Overview**, **Needs you** and
**Accepted**, counts what is **Running**, **Stuck** and what **Needs you**.
Select a count to open the matching tasks. The bar shows all accepted tasks by
state. Choose a project to narrow the counts and the lists together, or
refresh them at any time.

**Running** counts only tasks an agent is working on now. When an agent stops
reporting, its task leaves the list within a few minutes. **Home**, **Overview**
and **Updates** show the same number. **Running now** in **Updates** also shows
who is working, for how long, and the last thing they did.

A **+** after a number means there may be more than Tedix could count.
**Unavailable** means the count could not be read; it does not mean zero.

## Answer a card

1. Read the question, who asked it and what your choice will do. **What each
   choice does** explains every answer, and **Recommended** marks the one the
   asker suggests. Open the linked task or source if you need more context.
   For example, if an agent drafted a message about a short delivery, check
   whether it is asking you to confirm the missing quantity or to approve
   sending the message.
2. Choose the option that matches your decision. On a question with a text
   box, pick a suggested answer or write your own, then submit it. Selecting
   a suggestion fills the box; you can edit it before sending.
3. If **Confirm decision** appears, read the consequence and choose
   **Confirm** to proceed. If Tedix shows a newer note on the task, read it
   before answering again.

## Approve or reject an action

A request under **Approvals** names the action and who it reaches, for
example "Send message to jana@example.com". Read every input before you
decide; long text opens with **Show all**. **Undo** tells you when Tedix
cannot take the action back, such as an email that has been sent.

- **Approve** runs the action once, exactly as shown.
- **Reject** asks for an optional reason. The reason is kept with the request.
- If nobody answers before the request expires, the action does not happen.
  The request is listed under **Expired**. Ask the agent again if you still
  need it.

To find a request later, set the menu next to **Approvals** to **History**.
It shows approved, rejected and expired requests with the reason. Open **What
was asked** to read the inputs again.

## Leave it for later or hand it off

In **Decisions**, open **More actions** on the card. If it offers them, choose
**Snooze until tomorrow**, or **Snooze until…** to pick a date and time. The
card leaves the queue until then; the question stays open.

If your organization has designated an agent to decide routine questions,
choose **Let the CTO tedi decide** on an eligible question (look under
**More actions**). That agent receives the question and answers in its own
name. Requests for your consent or sign-in still need you.

## Let a teammate cover while you are away

1. Open **Settings** and find **Away and cover** on your preferences page.
2. Choose **Name a cover**, pick the teammate, your first day away and the last
   day of cover.

Through that period, an owner or admin you named also sees your questions and
task reviews in their **Needs you**, marked **Covering for** you. Their answer
is saved in their own name, and the request shows who answered for whom. You
can still answer too; the first answer closes it. The cover ends by itself
after the last day, or when you choose **End cover now**.

Cover gives nobody new access, and some requests stay with you and say why:

- approvals, sign-ins, consent and secrets;
- money, outside messages, legal matters and deleting data;
- private questions from your own agent sessions, and steps only you can take;
- requests to take work on, and questions your teammate asked themself.

A member who is not an owner or admin cannot answer for you, so everything
stays with you. Questions that went to your own lead agent stay where they are,
and the cover gets no separate phone or browser notification: they find the
requests in **Needs you**. You can also ask an agent signed in as you to set
your cover. [A schedule](./skills-page.md#let-a-teammate-cover-a-schedule) has
its own cover for failure notices.

## Take back a request you no longer need

If you asked for an approval, or an agent asked while working for you, and
it is no longer needed, open the request and choose **Withdraw request**. It
leaves everyone's list, and nobody can approve it afterwards. **Activity
log** in Settings shows who withdrew it. An agent can withdraw what it asked for itself. You
cannot withdraw someone else's request; if you decide on it, decline it.

Tedix also withdraws requests on its own when a task is completed or
cancelled, a reply or run is stopped, or a chat is archived or deleted.

## Check what happened after your answer

Tedix saves your answer with the request and routes it back to the agent
that asked. The agent can then take the next step its permissions allow and
record what it did on the linked Work Item. A coding agent may receive the
answer at its next prompt. To see whether it acted, open the Work Item and
look for the resulting action or evidence, such as the sent message.

You can also start from **Inbox**. Its **Needs you** section links to
individual cards; **Open in Work** takes you to the full list.
**Unread notices** lists updates such as new messages and changed files.
Marking a notice as read clears the notification without answering the card.
