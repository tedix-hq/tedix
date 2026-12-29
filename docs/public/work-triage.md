---
sidebar:
  order: 33
title: "Triage proposed work"
topic: "Platform"
resource_type: guide
description: "Review work that someone proposed in Tedix OS: accept it, decline it, mark it as a duplicate or snooze it, and give accepted work a project."
summary: "How proposed work reaches triage, how to decide on it, how to file work under a project, and what happens next"
read_when:
  - You see Proposed work in Work → Needs you
  - Deciding what to do with a task an agent or teammate suggested
  - Finding accepted work that has no project
visibility: public
---

# Triage proposed work

Anyone and any agent can suggest a task. Nothing starts until an owner or
admin of your organization agrees to it. The **Proposed work** view is where
they decide.

## How new work arrives

A suggested task is saved as a Work Item that is **proposed**: nobody has
agreed to it yet. Proposals come from a teammate, from an agent that noticed
something to do, from a scheduled check, or from a support ticket nobody owns
yet. They stay in triage until someone decides.

For example, an agent reviewing your billing emails suggests "Review the
dunning recovery email copy". It appears in triage, and nobody starts it
until an owner or admin accepts it.

To add a task yourself, open **Work** and choose **New task**, or search for
“New task” with **Cmd+K** (**Ctrl+K** on Windows and Linux). Say what needs doing
and choose its project. If your organization has no project yet, name the first
one there. The new task opens and is proposed like the others: an owner or
admin accepts it on its page or in triage. You can also ask for a task in chat.

A workspace's **Work** tab offers **New task** too, and the task appears in that
tab. It goes into the project linked to the workspace; with several, you choose
one. If none is linked yet, the project you choose or name is linked first,
which takes an owner or admin.

Changed your mind about a task you proposed? Open it and choose **Withdraw
proposal** under **⋯**. This works until someone starts to act on it.

## Open the view

1. In Tedix OS, open **Work** and then **Needs you**.
2. Choose **Proposed work** (`/work?tab=needs-you&type=proposed`). The number
   next to it is how many proposals wait.

Owners and admins can decide. Other members can read the list, and it says
that an owner or admin decides what happens to proposed work.

## Choose a queue

Triage shows one queue at a time. Use **Queue** to switch:

- **No project yet** lists proposals nobody has filed under a project.
- Each project is listed with the number of proposals waiting in it, busiest
  first.

The table shows each proposal's **Title**, **Project**, **Owner**,
**Priority** and when it was **Proposed**, most urgent first and then oldest
first. Open a title to read the full Work Item. Under the table, a line tells
you how many proposals wait and how many are snoozed. Only the first page of a
long queue shows; decide on some to see the rest.

If a queue is empty, it says **Nothing waits in this project** or **No
proposals without a project**.

## Decide on a proposal

You can also choose **Accept** or **Decline** on the task's own page. An accepted
task that is not running has **Cancel task…** there, under **⋯**.

In the **Decide** column, choose **Accept**, or open the arrow next to it for
**Decline**, **Duplicate** or **Snooze**. Each opens a short form. Choose
**Keep it** to close it without deciding.

### Accept

Accept when the work should be done.

1. Check **Project**. See [Give it a project](#give-it-a-project).
2. Under **Done when**, say what will be true when the work is finished. This
   is required.
3. If nobody owns the proposal, the form says so. Accepting makes you its
   accountable owner; you can hand it to someone else afterwards.
4. Choose **Accept**.

### Decline

Decline when the work should not be done. If you write a **Reason**, the person
or agent who proposed the work can read it. Declined work is cancelled.

### Duplicate

Choose **Duplicate** when other work already covers it. Type at least three
letters of that Work Item's title, pick it from the matches, then choose
**Duplicate**. Tedix links the two and cancels the proposal. Only accepted or
finished work can be the original.

### Snooze

Snooze when it is not the right time. Under **Bring it back**, choose
**Tomorrow**, **In 3 days**, **In a week** or **In a month**, then choose
**Snooze**. The proposal leaves the queue and returns on its own at the same
time of day. It stays proposed in the meantime, and the count under the table
shows how many are snoozed.

## Give it a project

A project is where a Work Item lives for boards, owners and runners. You can
set it when you accept, or afterwards.

**When you accept:** the **Project** field starts with the proposal's current
project. Pick another one if it belongs elsewhere. If it has no project, you
can leave it as **No project (Inbox)**. Tedix then files it in your
organization's Inbox area, so it stays easy to find.

**Later, under Unfiled:** below the triage table, **Unfiled** lists accepted
work that has no project, including tasks Home started without one. In the
**Project** column, choose **Choose a project** and pick one. The row shows
**Moving…** and then leaves the list. This section appears only when something
is waiting. As with triage, only owners and admins can move work from here.

## What happens next

- **Accepted:** the Work Item is no longer proposed. It leaves triage and
  appears in the project's work, with its **Done when** and owner. A tedi or
  runner can pick it up once its readiness check passes. Follow it from
  **Accepted**, then **Done**.
- **Declined or marked duplicate:** it is cancelled, and the reason or link
  stays on the Work Item.
- **Snoozed:** it comes back to the queue on the date you chose.

A failed decision shows an error in the form. Nothing changes until it
succeeds, so you can try again.

Triage is meant to end up empty. For the commands and terms behind it, see
[How work is organized](./how-work-is-organized.md#triage-sort-new-work-before-accepting-it).
For the other kinds of request in **Needs you**, see
[Answer what needs you](./needs-you.md).
