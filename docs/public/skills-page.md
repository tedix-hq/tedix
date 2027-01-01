---
sidebar:
  order: 61
title: "Find, test, schedule and archive skills"
topic: "Platform"
resource_type: guide
description: "Use the Skills page in Tedix OS to find a skill, read its versions and files, run a test, change its schedule, move it to a folder and archive it."
summary: "A guide for organization members using the Skills page and a skill's detail page"
read_when:
  - Looking for a skill your organization already has
  - Checking what changed between two versions of a skill
  - Running a test, changing a schedule, filing a skill in a folder or archiving it
visibility: public
---

# Find, test, schedule and archive skills

A skill is a saved procedure your tedis can follow. Some skills are
instructions only. Others also include a script, which Tedix can run for you.
This guide covers the **Skills** page in Tedix OS: how to find a skill, read
its versions and files, run a test, schedule it, move it to a folder and
archive it. To decide between a skill, an automation and a flow, read
[Skills, automations, flows and runs](./skills-flows-workflows.md).

## Who can do what

Everyone in the organization who can open Tedix OS can find a skill and read
its overview, runs, versions, settings and files. Changing a skill needs more:

| You want to                                 | You need                  |
| ------------------------------------------- | ------------------------- |
| Search, filter, open and read a skill       | Any member or viewer role |
| Run a skill, copy it or move it to a folder | The owner or admin role   |
| Run a test, turn a skill on or off, archive | The owner or admin role   |
| Change a schedule                           | The owner or admin role   |

If a button in this guide is missing, your role is usually the reason. Ask an
owner or admin, or see [Manage organization settings and members](./organization-settings.md) for how roles are set.

## Find a skill

1. In the sidebar, under **Team**, choose **Skills**.
2. Type in the search box to match a skill's name or purpose. The count in
   the box shows how many skills match.
3. Use the menu beside it to choose **Current skills** (the default),
   **Including archived** or **Low quality**. **Low quality** is for owners
   and admins.
4. For more choices, open **List options**:
   - Show **Reusable skills** (the default), **Learned lessons** or
     **One-off scripts**.
   - Choose **No grouping** or **Group by folder**.
5. Open a skill by choosing its name.

Each row shows the skill's **Status**, such as **Active**, **Proven** or
**Draft**, and when it was **Last used**. **Details** says whether it is a
script or instructions and which tedi it belongs to. The list shows 20 skills
per page.

The other tabs at the top are **Schedules**, **Workflows** and **Apps in
skills**. **Workflows** lists the skills that include a script. Only owners
and admins see **Apps in skills**: choose an app to see how many of the things
it can do your skills use, and which skills name no app action or one the app
doesn't have.

## See everything that runs on its own

Open **Schedules**. One list shows scheduled skills, tedi and workspace chat
reminders, workspace apps that run by themselves and tedis that start when an
event arrives, such as a new email. You see the ones you have access to. The
Schedules app in a workspace shows the same list.

- **Runs** says when it runs, in your time zone.
- **Last result** says how the last run ended and when. For a skill, choose
  the result to open that run.
- **Next run** says when it runs next, or that it waits for an event.

Choose **Run now** to start a scheduled skill at once. The menu at the end of
a row has the rest. What you see depends on what the row is and on your role:
**Change days or time** and **See past runs** for a skill, **Pause** or
**Resume**, and **Delete**. To start a tedi when something
arrives, choose **Add event trigger**.

Tasks that repeat are in the same list, as **Repeating task**, with the name of
the person or tedi that does them. Choose the task's name to open it. For a
tedi's task you can choose **Pause**, **Resume** or **Stop repeating**, which
also cancels its next run. For a person's task there is only **Stop
repeating**; the open task stays. To set one up, see
[Make a task repeat](work-triage.md#make-a-task-repeat).

### Let a teammate cover a schedule

An owner or admin can name who hears about a scheduled skill's failures while
someone is away. Open the skill's **Settings**, choose **Name a cover**, pick
the teammate and the last day. Through that day, notices that a run failed or
the schedule was paused go to the teammate. Then they go back to the usual
person, with nothing to switch off.

The tedi, the run times and connected accounts do not change. The usual person
still handles notices already in their inbox and reconnects their own
accounts. Approvals and questions go to the same people as before. You can
also ask an agent signed in as you to name the cover.

## Read a skill

A skill's page has a name, a short description, a status and five tabs. The
box on the right shows its **Owner**, its **Version** and, if it is scheduled,
its **Next run**.

| Tab          | What it shows                                                                              |
| ------------ | ------------------------------------------------------------------------------------------ |
| **Overview** | How it is doing over 24 hours, 7 days or 30 days, a typical run, recent runs and feedback. |
| **Runs**     | Every run, with filters for status, what started it, time and version.                     |
| **Versions** | Each saved version, newest first.                                                          |
| **Settings** | The schedule, owner, what depends on the skill, connections and inputs.                    |
| **Files**    | The saved instructions and script.                                                         |

### Read its versions

Open **Versions**. Each row is one revision, for example **Revision 10**. The
newest is marked **Current**. A row shows:

- the change note, or "No change note recorded."
- when it changed, how many runs used it and how many completed.
- a **Test passed** badge if a test run of that version passed. It links to
  that run.

Each row has these buttons:

- **View source** opens the instructions and script that version ran with.
- **Compare with previous** shows what changed from the version before it.
  It appears once a version has been run.
- **Make current** makes an older version the current one again. It appears
  on older versions that have been run.
- **Technical details** shows checksums, the run the files came from and any
  notes on record.

### Read its source

Open **Files**. Choose a file in the list, such as `SKILL.md` or
`scripts/workflow.ts`, to read it. Use **Copy** to copy its text. Below the
files, **Workflow anatomy** lists what a run does step by step. Select a step
for details. A skill with no script has only its instructions.

## Run a test

A test run tries one version of a skill once, with the permissions of a tedi
you choose. It does what a normal run does, so choose the tedi and the values
with care.

**Test run** is offered for a skill that is a **Draft** and has a script. A
draft is a skill that is turned off, for example a new one, or one that failed
before. The banner on its page says why it is a draft and what to do next.

1. Open the skill. As an owner or admin, choose **Test run**. If it is not the
   main button, open **More skill actions** and choose **Test run**.
2. In **Run as**, select the tedi.
3. Fill in the values the skill asks for. A skill with no listed inputs shows
   **Parameters (JSON object)** instead.
4. Choose **Run test**. Tedix opens the run so you can follow it.

The test counts only when the run finishes and reports that it passed. The
version then shows **Test passed** on the **Versions** tab, and the skill turns
on. If you choose **Turn on** before a version has passed, the page asks
you to run a test first.

If the run finished but never reported that it passed, the run list says
**Test finished without saying it passed**. Ask an agent in chat to make the
skill check its own result during a test, then run the test again.

To run an active skill once without a test, choose **Run now**, select the
tedi and fill in the values.

## Schedule a skill

Open the skill, then **Settings**. The **Schedule** section lists when the
skill runs on its own, in your time zone. Each row shows the time in words, an
**On** or **Off** badge, the next run, the last run and which tedi it runs as.

- **Turn off** or **Turn on** pauses or resumes the schedule.
- **Change days or time** opens **Change schedule**. Pick the **Days** and the
  **Time**, then choose **Save**. A schedule that runs on a more complex pattern shows a field for
  the schedule in UTC instead, with the five fields written out below it.
- **Open latest run** opens the most recent scheduled run.

Each change is saved as a new version of the skill. A skill with no schedule
shows **No schedule**: it runs only when someone starts it. To run it every
morning, choose **Add schedule**, then pick the days and the time. The skill
has to be turned on and have an owner first; the page says which one is
missing. The **Time zone** starts as your computer's; search by city to change
it. To try a schedule before it repeats, choose **Save paused**, then **Run
now** in **Skills > Schedules**, and resume it when the result looks right. The
form says about how many credits a run uses, and warns when your organization
has too few. If every tedi shares the skill, choose **Choose an owner** in the same
tab and pick the tedi that does the runs.

To stop all scheduled runs and keep the skill, open **More skill actions** and
choose **Turn off**. The skill becomes a draft until you turn it back on.

## Save a finished chat as a repeatable task

After a chat that went well, such as a monthly cost overview, an owner or admin
can save it so teammates run the same thing with other values.

1. In the chat, open the chat menu (**⋯**) and choose
   **Save as repeatable task…**.
2. Tedix suggests a name, what the task produces, the steps, and what changes
   each time, such as a month, a customer or a file. Change, add or remove
   anything. The value this chat used is shown next to each input for you only.
3. Choose **Preview what is shared**. The preview is the whole of what gets
   saved. Marked words also appear in your chat, so check them. A name that
   starts a line may not be marked, so read the whole text.
4. Choose **Save for the team**. The task is saved as a skill and turned on.

A task saved from a chat in a shared workspace is listed in that workspace, so a
teammate's run starts there, where its files are. A task saved from your private
chat is not linked to a workspace.

The chat itself, its files and its results are not saved with the task. To
suggest a task, Tedix sends the chat's messages to a model your organization
uses. A chat that used a model on a computer is not sent, and you write the
task yourself. A chat that read a personal account cannot be saved as a task.

A teammate opens the task under **Skills**, chooses **Use in chat**, fills in
the values and chooses **Open chat**. The new chat has the task and the values
written but not sent. They attach any file the task asks for, then send.

Before they open it, the dialog says where it runs. If they can write in the
task's workspace, the new chat opens there, and members of that workspace can see
it. If they cannot, the dialog says so and the chat is private: the task cannot
change documents in that workspace. Tedix does not give them access or move a
chat. For a task saved earlier, add the skill to its workspace.

## Move a skill to a folder

Folders keep a long list tidy. They do not change what a skill does.

1. Open the skill.
2. Open **More skill actions** and choose **Move to folder**.
3. Type a name under **Destination folder**, or pick one with **Choose an
   existing folder**. Use lowercase letters, numbers and hyphens, and a slash for
   a subfolder, such as `reports/weekly`.
4. Choose **Move skill**. To take it out of a folder, choose **No folder**.

To see the folders, set **Group by** to **Group by folder** on the Skills
page.

Do not confuse this with **Move to another tedi** in **Settings**, which hands
the skill and its schedule to a different tedi after a set of checks.

## Archive a skill

Archive a skill you no longer use. It leaves the list and its schedule stops.
You can bring it back later.

1. Open the skill.
2. Open **More skill actions** and choose **Archive**. You can also choose
   **Actions** on its row in the list, then **Archive**.
3. If something depends on the skill, the dialog lists it under "These stop
   working if you archive it." Check the list. **Settings** also shows these
   under **Used by**, marked **Stops if archived**.
4. Choose **Archive**, or **Archive anyway** if the list is not empty.

To archive several skills at once, tick their rows in the list and choose the
button that shows how many are selected.

To restore one, set **Show** to **Including archived**, open **Actions** on
its row and choose **Restore**. On an archived skill's own page, choose
**Restore**.

## Related guides

- [Skills, automations, flows and runs](./skills-flows-workflows.md)
- [Build, operate and tune a factory](./build-operate-tune-factory.md)
- [Look up Tedix terms](./concepts.md)
