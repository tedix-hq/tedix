---
sidebar:
  order: 33
title: "Decide on tasks and follow them"
topic: "Platform"
resource_type: guide
description: "Accept, decline, merge or snooze proposed work in Tedix OS, then stop, change, restart or follow up on a task you accepted."
summary: "How to decide on proposed work, file it under a project, and stop, change, restart or follow up on a task"
read_when:
  - You see Proposed work in Work → Needs you
  - Deciding what to do with a task an agent or teammate suggested
  - Finding accepted work that has no project
  - Stopping, changing or restarting a task, or asking for more after it is done
visibility: public
---

# Decide on tasks and follow them

Anyone and any agent can suggest a task. Nothing starts until an owner or
admin of your organization agrees to it. The **Proposed work** view is where
they decide. Afterwards, you follow, stop or change the task on
[its own page](#stop-change-or-follow-up-on-a-task).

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

Owners and admins can assign the task to Tedi right there. The form then names
the tedi that will do it, links to what that tedi may do, and lets you choose
another one you may use. You can still change it on the task's page until the
task is accepted.

To add several at once, paste a list into **What needs doing?**. Each line
becomes a task, and **Make it one task** turns it back. To move over from another
tool, see [Bring your tasks from another tool](#bring-your-tasks-from-another-tool).

A workspace's **Work** tab offers **New task** too, and the task appears in that
tab. It goes into the project linked to the workspace; with several, you choose
one. If none is linked yet, the project you choose or name is linked first,
which takes an owner or admin.

Changed your mind about a task you proposed? Open it and choose **Withdraw
proposal** under **⋯**. This works until someone starts to act on it.

## Change several tasks at once

In a workspace's **Work** tab, on a computer or a phone, tick the box on each
task in **List** or **Board**, then choose **Change tasks**. Pick one thing to
change for all of them: owner, due date, priority, size label, project or work
group.

Before anything is saved, Tedix shows how many tasks will change, which already
have that value, and which it will skip and why. Finished tasks are skipped.
Owners and admins can change all six. Members can change the priority of tasks
they may edit, and the due date of those they also do themselves.

After a change to the owner, due date, priority or size label, **Undo** puts the
earlier values back. It stays above the list after you close the window, until
you leave the page or start another change. A task that someone edited in the
meantime is never overwritten: Tedix leaves it as it is and names it, both when
you make the change and when you undo it. A project or work group move has no
**Undo**; select the tasks and move them back.

## Bring your tasks from another tool

You can move a whole task list to Tedix without connecting the other tool.
Export the list there, then choose **Work → Import tasks**.

| From          | What to choose                                                       |
| ------------- | -------------------------------------------------------------------- |
| Trello        | Export the board as CSV. The free plan offers only JSON, which works |
| Asana         | Export the project as CSV                                            |
| Linear        | Export the issues as CSV                                             |
| Notion        | Export the database as CSV and open the ZIP file you get             |
| A spreadsheet | An Excel or CSV file, or rows you copy together with their headings  |

Choose the file or paste the rows, then **Continue**. Nothing is added yet. You
see how many tasks come in and can check:

- **Project:** a new one named after the file, or one you already have.
- **People:** who each name in the file is. A person who has not joined yet keeps
  the name in the task's details, and the task comes to you until you hand it over.
- **Dates:** if a date such as 03/04 can be read both ways, you say which it is.
- **Columns:** what each column holds. Change any that was read wrongly.

- **Source lists:** owners and admins can map each list to an existing open
  Work group in the chosen project. Moving a list this way doesn't start the
  tasks or send them for review.
- **Source labels:** map labels that express urgency to Priority. An explicit
  Priority column wins; otherwise the highest mapped priority wins. Values
  without a destination stay as text. The preview names those fields under
  **Kept as text in Details**.
- **Comment history:** Trello JSON includes comments when the export contains
  them. A table can include **Comments**, **Comment Author**, and **Comment
  Date**. Plain text in a comments cell becomes one history entry. Imported
  comments appear in task activity with the exported author and date when
  available. They're labeled as imported and don't notify anyone.

Tasks that are finished or archived in the other tool are left out. Files and
subtasks stay in the other tool.

When an owner or admin imports, the tasks are accepted right away. Anyone else's
wait as proposed work. People don't get a message for each task; they find
theirs under **Work**.

**The same list again:** tasks that are already here are noticed and left alone,
so you can export once more on the last day and add only what is new. In a
spreadsheet or Notion file, a task counts as the same when its name is the same.

**Undo:** choose **Undo import** right after, or later under **Earlier imports**
in the same window, for 30 days. Tasks that somebody has commented on, started or
finished stay. A project that the import created stays too.

A list can hold up to 1,000 tasks. In chat, you can ask an agent to import a list
or to undo an import.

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

## Stop, change or follow up on a task

Open the task from **Work**. Its page shows who does it, the latest run and,
when it is finished, the result. What you can do there depends on your access.

### Stop a task that is running

1. Open the **Runs** tab.
2. Choose **Stop run**, then **Stop run** again to confirm. To let it go on,
   choose **Keep running**.

Stopping the run does not undo what the agent already did.

To drop an accepted task that is not running, open **⋯** and choose
**Cancel task…**. The page then says that nobody needs to do anything more.

### Change what you asked for

Choose **Edit task details**. You can change the title, description,
**Done when**, priority, due date and start date. Then choose **Save task
details**. An owner or admin can change the dates, and so can the
person who does the task. If someone else gave them the task, that person gets
one Inbox notice with the old and the new date.

If a tedi is already working, it carries on with the earlier text, and the
page tells you so when you save. When its answer arrives, the task stays open
and says **This answer is for the earlier task text.** Choose **Start again**
to have the new text done.

### Add photos and files to a task

Choose **Add photos or files** when you create a task, or later under **Photos
and files** on the task's page. The button under a comment adds them to that
comment. On a phone, you can choose from your photos or take a new one. You can
add up to 20 files at a time, each up to 200 MB. If you paste a list to create
several tasks, add the files to each task afterwards.

Select a photo or file to see it larger or download it. Everyone who can open
the task can open its files; nobody else can, even with a copied link. You can
delete files you added, and owners and admins can delete any. Deleting a
comment also deletes the files you posted with it.

### Turn a photo into a task

Choose the camera button, **Photo task**, at the top of any page. On a phone,
take a photo or pick one from your library. Then type one sentence, or tap the
microphone and say it. Tedix proposes a title, a workspace and, for owners and
admins, who owns the task: it uses a workspace or person your sentence names,
and otherwise the workspace you are in or used last, and you as the owner.
Change anything that is wrong, then choose **Create task**. The photo is on the
task, and the task waits to be accepted like any other new task.

Tedix removes location data from the photo before saving it, unless you select
**Keep location data**.

Without a connection, Tedix saves the capture on your device and shows a counter
next to the camera button. It is sent once when you are online again, while
Tedix is open, or the next time you open it. Open the counter to see what is
waiting or to delete one. Opening Tedix itself still needs a connection, so keep
it open if you expect to lose signal. Signing out deletes captures that were not
sent.

### Ask someone about a task

Open the task's **Activity** and choose **Ask someone**. Pick the person, say why
you are asking them, and write the question, for example whether a refund is
fine. It waits in their **Needs you**, and their answer appears on the task under
**Updates** with their name. If a question is about money, messages, publishing
or deleting and someone edits the task before it is answered, Tedix withdraws
the question and says so on the task. Ask again if you still need the answer.

### Make a task repeat

A task that a person does can come back by itself. Choose **Repeat** when you
create it, or later under **Edit task details**.
It can repeat every day, on chosen days of the week, once a month, or some days
after it is done. The due date is the day of the first one.

- Only one is open at a time. When it is completed, the next one appears with
  the same text, person and project.
- If nobody did it by the next due day, the open task moves to that day. Missed
  ones do not pile up.
- A monthly task on the 29th, 30th or 31st uses the last day of a shorter month.

The task's page says how it repeats. **Skip to…** leaves out one and moves the
task to the next day. **Stop repeating** ends it and keeps the open task.
You can set and end the repeat of a task you made for yourself; for any other
task, an owner or admin does.
Cancelling the open task also stops it. You can ask for all of this in chat.
Repeating tasks are also listed under **Skills**, **Schedules**.

### Have a tedi do a task again and again

Let the tedi do the task once. When it is finished and you want it done
regularly, choose **Repeat this task** on its page. Pick the day of the next
run and how often it repeats, then choose **Repeat task**. This takes an owner,
an admin, or someone the project lets accept tasks.

- The same tedi does it each time, with its own permissions.
- Each run is a task of its own, with an owner, a result and a history. It
  starts by itself soon after midnight on its day, in the time zone you chose
  it in, and can use credits.
- Only one is open at a time. If the task needs approval of its result, the
  next run waits until you decide.
- If a run fails, the tedi tries again on the next day it is due.

**All runs of this task** on the page links to every run, 20 at a time. Choose
**Show older runs** to go further back. Next to **Repeats**
you can choose **Skip to…**, **Pause** or **Stop repeating**. After a pause,
**Resume** goes on with the next day it is due; days that passed are left out.
Stopping also cancels the next run.

The runs start for the person who set the repeat. If they leave the
organization or may no longer accept the task, the open run says so, and an
owner or admin can set the repeat again under **Edit task details**.

### Start again after a problem

If a run stopped early, the page says **The last run did not finish.** Choose
**See the last run** to find out why, then **Start again**.

### Ask for more after it is done

Open the task from **Done** and read **Result**. Under **Is something missing
or wrong?**, choose **Make a follow-up task**. A new task form opens with a
title and a link back to the first task. Say what is still needed. The finished
task stays as it is and lists the new one under **Related tasks**.

Triage is meant to end up empty. For the commands and terms behind it, see
[How work is organized](./how-work-is-organized.md#triage-sort-new-work-before-accepting-it).
For the other kinds of request in **Needs you**, see
[Answer what needs you](./needs-you.md).
