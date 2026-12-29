---
sidebar:
  order: 16
title: "Computers and shared limits"
topic: "Operate"
resource_type: guide
description: "See which of your Macs run agents, what each agent is doing, which work is waiting or paused, and how to add or pause a Mac."
summary: "Read the Computers page and its Limits tab, understand waiting and paused, and add or pause a Mac"
read_when:
  - Checking which Macs are running agents for your organization
  - Finding out why a task is waiting, paused or not started
  - Setting a shared limit so only a few tasks use a resource at once
  - Adding a Mac or pausing one that should not take tasks
visibility: public
---

# Computers and shared limits

**Computers** in Tedix OS lists the computers your agents run on. Each
computer runs the Tedix runner, which picks up tasks for your organization
and carries them out with the agent apps on that computer, such as Claude
Code, Codex or OpenCode. The page shows what each agent is doing right now,
what it finished today, and how much of each plan is left.

Open it from the **Computers** item in the sidebar. The **Limits** tab next to
the heading controls shared limits.

## Read the headline

**Machines**, at the top, lists every computer that has reported, with its CLI
version, its last report and whether **Write tools** are on. They let tedis
[change files on that computer](./mac-machine-tools.md).

The line below it counts what is running:

- **2 computers · 3 agents working on 5 tasks** means three agents are busy.
- **2 computers · no agents working right now** means every agent is idle,
  waiting or stopped.

Below it, **Work waiting** links go to what is holding work back:
**questions for you**, **approvals** and **paused** tasks. Select one to open
the Needs you list or the Work Item.

## Read a computer card

Each computer has its own card. The card header shows:

- The computer's name and a summary such as **1 working · 1 idle**.
- The Tedix CLI version on that computer.
- The **Routing rules version** it last applied. If a newer one exists, a
  **Routing rules out of date** badge appears. Its runner has not picked up
  the newest rules for sharing out tasks yet.
- **Plan use** meters for each agent provider, showing the percentage left
  and when the window resets, when Tedix can read that information.

Under the header is a table with one row per agent:

| Column        | What it shows                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Agent         | The agent's name. A small badge shows if it has skipped tasks.                                                                                                                       |
| Status        | What the agent is doing now (see the table below).                                                                                                                                   |
| Working on    | The task it is running, its phase (**Starting**, **Working**, **Finishing**) and the last step it reported, such as a pending tool. **+2 more running** means more tasks are active. |
| Last activity | When it last picked up a task and when it last finished one.                                                                                                                         |
| Today         | Counts for today: **succeeded**, **failed**, **shipped, not checked** and **waiting for you**.                                                                                       |

Select the arrow next to an agent's name to open its details:

- **Problem**: the most recent problem the runner reported.
- **Last 24 hours**: how many tasks were paused and how many times the runner
  was restarted. A warning shows restarts in the last hour.
- **Tasks it couldn't take**: each skipped task, why it was skipped and when
  it will be retried, with totals.
- **Recent runs**: the latest finished runs with their result and summary.
- **Last observed**: when the computer last reported, and its CLI version.

Each row has one of these statuses:

| Status          | Meaning                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Working         | The agent is running a task.                                                                                                  |
| Waiting         | The runner is waiting to take its next task or to be started. A service runner that is starting also shows **Starting**.      |
| Waiting for you | The agent asked a question and needs a reply from a person. Answer it in Needs you.                                           |
| Idle            | The agent is running and has nothing to do.                                                                                   |
| Stopped         | The runner has failed or is not running. Use the steps in [Troubleshoot a task](./troubleshooting.md) if it does not restart. |
| Not reporting   | The runner has not reported for longer than its allowed window, so its status may be out of date.                             |

## Waiting and paused

These two words mean different things, so check which one you see:

- **Waiting** means the agent is ready but has to wait for something to
  happen first. A task can show a retry time, such as **Retry in 10 minutes**,
  after which Tedix tries again. The other common reasons are a usage limit
  that has not reset, a task that is not ready yet, or a shared limit that is
  full (see [Limits](#limits)).
- **Paused** means Tedix is holding the task. The agent will not start it
  until Tedix assigns it or the hold is released. A task can show
  **Paused until Tedix assigns it**. The **paused** link under Work waiting
  opens the list of these tasks.

Other skip badges:

- **Waiting for you**: a person must answer or consent first. Open Needs you.
- **Approval required**: an owner or reviewer must approve the action.
- **Usage limit**: the provider reports a limit, such as a rate limit or no
  credits. The task waits for the limit to reset.
- **Parked**: the task is set to start later or has failed several times and
  is retried later.
- **Access check**: Tedix could not confirm the access the task needs.
- **Not assigned yet**: no coordinator is ready to take the task.
- **Passed on**: the agent skipped the task for another reason. The details
  say what happened.

## Limits

Some resources can only serve a few tasks at a time, such as a shared test
machine, a file or a release step. Set a **shared limit** in the **Limits** tab
so that Tedix never starts more tasks than the resource can handle.

- **All** shows every limit. **Full** shows only limits with no room right now.
- Each limit shows its name, how many can use it at once and how it is shared.
  **Up to the limit at once** lets several tasks share it. **One at a time**
  lets only one task use it. Each row also says how many places are free and
  in use, such as **1 free** and **0 in use of 1**.
- The people and agents using a limit appear under it: the Work Item, the
  agent, how many it uses and the time it is held until. If a limit is full,
  open the Work Item to coordinate, or wait until a place is free.

To add a limit, choose **Add a limit**, enter a name, the number of places
and how it is shared, then choose **Add limit**. A place is taken when a task
starts and freed when it ends. To change a limit, choose **Edit** on its row.
The name cannot change after you create it, but you can change how many
places it has and how it is shared. Save the change. The list refreshes after
a save; if Tedix refuses the change, the form shows the error.

## Add a Mac

1. Install the Tedix app on the Mac and sign in, as described in
   [Desktop app (beta)](./desktop-app.md#use-tedix-cloud). The **Computers**
   page shows a **Set up this computer** link when no computer has reported yet.
2. In **Settings → Agents**, choose **Use** next to each app you want to use
   (for example, **Use Codex**) and follow
   [the steps in your browser](./desktop-app.md#turn-on-the-agent). Tasks run
   only while Tedix is open, so Tedix also turns on **Open at login**. Sign in
   to macOS after a restart. If FileVault is on, someone must unlock the Mac
   first.
3. Open **Computers**. The new Mac appears as a card after it reports. If it
   does not appear after a few minutes, open the Tedix app on the Mac and
   check **Check this Mac** in its menu.

If you use the command line, the steps are in the [CLI guide](./cli.md). A
runner added with `tedix runner serve --install` is started by the host agent,
which `tedix host-agent install` runs at login.

## Pause a Mac

The Computers page does not have a pause switch. Choose the way that matches
how the Mac runs Tedix:

- **Stop all tasks on the Mac:** choose **Pause Work on This Mac** from the Tedix
  menu bar icon. Choose **Resume Work on This Mac** to start again. You can also
  switch off every agent in **Settings → Agents**, or quit Tedix. Switching off the last agent turns off
  **Open at login** too. Tedix stops taking new tasks; an agent that is midway
  through a task may take a few minutes to stop.
- **Stop one runner:** run `tedix host-agent runners disable <key>`, where
  `<key>` is the runner's key from `tedix host-agent runners`. The host agent
  stops that runner at its next check. Run `tedix host-agent runners enable
  <key>` to start it again.
- **Stop the host agent:** run `tedix host-agent uninstall` to remove
  the login service on macOS. Run `tedix host-agent install` to add it back.

After you pause a Mac, its agents show **Stopped** or **Not reporting** on
the card once their reports go stale. Check the Work Item of any task that was
running there before you assume it finished.

## Related

- [Desktop app (beta)](./desktop-app.md) for installing the Mac app and
  turning on agents.
- [Troubleshoot a CLI connection or a task](./troubleshooting.md) when a task
  does not start or a computer does not report.
- [Build a workspace app](./build-a-workspace-app.md#sidebar-pages-computers-and-usage)
  to replace the built-in Computers page in your workspace.
