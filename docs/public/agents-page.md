---
sidebar:
  order: 62
title: "See your agent sessions on the Agents page"
topic: "Platform"
resource_type: guide
description: "Use the Agents page in Tedix OS to see which agent sessions are running, waiting for you or finished, read a session's details, and stop or reassign its task."
summary: "A guide for organization members using the Agents page, titled Sessions on screen"
read_when:
  - Checking which agent sessions are running, waiting for you or stuck
  - Finding out what a session did, what it cost or which task it belongs to
  - Stopping a run or changing who owns its task
visibility: public
---

# See your agent sessions on the Agents page

The Agents page is a list of your agent sessions. A session is one stretch
of work by an agent, such as a Claude or Codex window on your Mac or a run by
one of your tedis. Use the page to see which sessions are working, which are
waiting for you and which have finished. On screen, the page is titled
**Sessions** and reads "See which sessions are working, waiting or need your
help."

To start, open the page and look at the **Status** column. Rows marked
**Needs you** come first.

## Open the page

The page is an app, so where it appears depends on how your organization set
it up:

- In the Tedix Mac app, open **Chat** and choose the **Sessions** tab beside
  **Conversations**.
- In a workspace where an owner or admin added the Agents app, open the app
  from the workspace.

If you see "Agent sessions are unavailable for this account.", your account
cannot read sessions here. Ask an owner or admin. If sessions are not
reporting from your Mac yet, see
[Track sessions per project](./sessions-per-project.md) for how to switch
them on.

## Which sessions are listed

- **Your own sessions** from coding agents on your computers, such as Claude,
  Codex, Cursor, OpenCode, Antigravity and Devin. You do not see other
  members' local sessions.
- **Tedi runs** from your organization in the last day.
- **Skill runs** that report as sessions.

A session that has ended stays available for a day. Ended sessions are
hidden unless they recorded details. To see them, set the state menu to
**Ended**.

The list holds up to 200 of your sessions. When nothing matches, it shows **No agent sessions reporting** and tells you
how to switch sessions on.

## What each state badge means

The **Status** column shows one badge per session. Sessions are listed most
urgent first, in this order.

| Badge         | What it means                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Needs you** | The session stopped to ask you something or wait for a decision. The row is tinted amber.                               |
| **Blocked**   | The session hit a problem and could not continue. When it gave a reason, the badge reads "Blocked:" and the reason.     |
| **Done**      | The session reported that it finished. The row is tinted green.                                                         |
| **Running**   | The session is working and has reported recently.                                                                       |
| **Inactive**  | The session has not reported for 5 minutes. The badge adds "last seen" and the minutes, such as "last seen 12 min ago". |
| **Ended**     | The session was closed. It shows only when you choose **Ended** in the state menu, or when it recorded details.         |

**Inactive** means silence, not failure. A laptop that went to sleep looks the
same as a session that stopped. Tedix does not guess the cause.

## Find a session

Above the list are three menus and a search box:

1. **State** menu: **All**, **Needs you**, **Blocked**, **Done**, **Running**,
   **Inactive** or **Ended**. Each option shows how many sessions it holds.
2. **Project** menu: **All projects** or one project. An owner or admin can
   pin the app to a single project, and then only that project shows.
3. **Agent type** menu, labeled **All harnesses** on screen: choose one kind of
   agent, such as **Local · Claude**, **Local · Codex** or **Tedi**.
4. **Search sessions**: type part of a session's name, its task title or its
   latest activity line.

If nothing matches, the page shows **No matching sessions**. Clear the search
and menus to see the full list.

A line above the list, such as "Today: 3 runners · 120,000 measured tokens ·
$1.20 estimated · 100% run success", sums up today's measured runs. Cost is an
estimate. **View usage** at the top opens the [Usage page](./usage.md).

## Read a row

Each row has four columns. On a phone, they stack inside one card.

- **Session** shows the session's name. Under it are its source, project and
  model when known, then a link to its task. Choose the link to open the task.
- **Status** shows the badge described above.
- **Owner** shows which kind of agent runs the session, for example
  **Local · Claude** or **Tedi**. It names the agent, not a person. To see
  who is accountable for the task, open the task and read **Owner** there.
- **Last activity** shows the first line of what the session was asked to do,
  then its result, token count and estimated cost when known. A line that starts
  "What we learned" holds a lesson Tedix recorded. The time at the end shows
  when the session last reported. Hover to see the exact time.

## See a session's details

1. On the row, choose **More actions for** the session's name (the three-dot
   button).
2. Choose **Show details**. The option appears for sessions that recorded
   their activity.

A panel opens with:

- **Asked**: what the session was told to do.
- **Result**: what it reported at the end.
- **Tools**: each tool it used and how many times.
- Token counts for input, cached, output and reasoning.
- When it started and finished, how many commits it reported and how many tasks
  it touched, and whether the record is **Agent activity** or an **Imported
  observation**.

The same menu has **Open task**, which opens the task the session works on.

In the Mac app's **Sessions** tab, the menu also has **Show run**. Choosing a
session's name does the same thing. It shows the run's steps as they happen.
You can send the agent a follow-up there. You cannot stop the run from this
panel.

## Stop a session

The Agents page has no stop button. You stop a run from its task:

1. On the session's row, choose **More actions for** the session, then
   **Open task**.
2. On the task page, open the **Runs** tab.
3. Choose **Stop run** below the live run.
4. In **Stop this run?**, choose **Stop run**. To keep it going, choose
   **Keep running**.

The agent stops working on the task, and the run is recorded as cancelled.
Work it already saved stays. The button then reads **Stop requested**.

**Stop run** shows only while the run is live, and only if you may manage the
task. If it is missing, ask the task's owner or an admin. A session with no
task link cannot be stopped from Tedix OS. Close it in the app where it runs.

## Reassign a session's task

A session cannot be moved from the Agents page either. What you can change is
who owns the task:

1. Open the task, as described above.
2. On the **Overview** tab, find **Owner** and choose **Change owner**.
3. Under **Accountable owner**, choose a person or a tedi, then choose
   **Save owner**. The page shows "Owner saved."

Only an organization owner or admin sees **Change owner**. The page also shows
**Who does it**, which names the person, tedi or agent doing the task. Change the owner when the
task needs a different person or tedi to be accountable for it. To end a run
that is going wrong, stop it as described above.

## Related guides

- [Track sessions per project](./sessions-per-project.md)
- [See your computers, their agents and shared limits](./computers.md)
- [Organize goals, projects and tasks](./how-work-is-organized.md)
- [Read the Usage page: runs, models and cost](./usage.md)
