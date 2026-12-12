---
title: "Keep factories moving"
description: "What Tedix does when a factory goes quiet, what the Stalled panel shows, when you will be asked to decide, and how to read promises kept or missed."
summary: "Factory recovery, the Stalled panel and delivery promises for factory owners"
read_when:
  - Configuring a factory's idle threshold or delivery schedule
  - Explaining Stalled in Attention
visibility: public
---

# Keep factories moving

A factory is a scheduled setup that keeps a project's work going. When it goes
quiet, that is a problem to fix, not a task to leave for you to notice.
Tedix first asks the tedi that owns the factory to get back to work. You are
asked only when the tedi needs a decision, permission or a fact that only you
can supply.

Tedix checks every active project and objective about every two minutes. It
looks at recent runner activity, Work updates, and factory and skill runs. Paused,
archived and finished projects are skipped. If an objective already belongs to
an active project, Tedix handles it through that project, so the same factory
is never asked to resume twice.

## Set a continuity policy

Link a Workspace's factory to its Work project, so the factory's runs count as
activity for that project. Then update the project's settings to add
`metadata.continuity`. Keep the other settings as they are:

```json
{
	"continuity": {
		"idleHours": 24,
		"cadence": {
			"everyHours": 24,
			"minResults": 1,
			"description": "At least one delivered result each day"
		}
	}
}
```

- `idleHours` is how long a factory can go without activity before Tedix
  treats it as stalled. The default is 24 hours. You can set anything from 15
  minutes to 30 days.
- `cadence` is your delivery promise. `everyHours` sets how often it runs and
  `minResults` sets how many finished Work items it needs. `description` is the
  wording people see.

An objective that is not linked to a project can use the same settings under
`gateConfig.continuity`. A project always uses its own settings.

The project lead, or the tedi of the linked objective, is responsible for
recovery. You can name a backup tedi in `coordinatorTediId`. It takes over when
the owner is missing or inactive. If neither is set, Tedix notes "no owner" in
its learning log. It does not invent an owner, and it does not send a
housekeeping request to a person.

## How promises are counted

Promise periods start when the project or objective is created and are measured
in hours, in UTC. For each complete period, Tedix counts the Work items that
reached `completed` during it. If the count is at least `minResults`, the
promise is kept.

Only finished Work counts. Replies from the model, successful skill runs and
runner heartbeats do not count. A missed promise triggers recovery even if the
factory has been busy. Activity during a period that has already been missed
does not trigger another recovery for that same period.

## What recovery does

When a factory goes quiet or misses a promise, the owning tedi:

1. Reads the pending Work.
2. Picks the next useful item.
3. Starts it, or sends it to a runner through the normal approval path.

A recovery does not approve anything new, add budget or start a run that was
not already allowed. It must check existing claims and open requests first.
If there is no open Work, the tedi proposes three next goals and continues one
that you have already approved.

Tedix records each stall once. If the factory is still quiet after another full
idle period, Tedix sends one more recovery request. Acceptance of a request
never stops later checks. A missed promise triggers at most one recovery per
period.

## The Stalled panel

The **Stalled** label appears when a recovery has been accepted by the tedi. The
panel shows when the recovery was requested and what caused it. Acceptance only
means the tedi has taken the request. It is not proof that work has started.
Check the Work item itself to see progress.

If a decision is waiting for you, the panel names that decision and links to
it. The panel never shows a question addressed to someone else as yours.
Missed promises and gaps that are still waiting for recovery do not appear as
tasks for you.

The work map and dashboard use a related **Stalled** signal. Accepted Work
counts as stalled after the number of hours shown on the map passes without an
event.

## When you will be asked to decide

You will be asked only when the tedi cannot continue without you. The request
states:

- The blocker.
- The exact decision you need to make.
- The options.
- A link to the evidence.

The tedi reuses an open request for the same factory and blocker. You will not
receive a new request for the same problem each time the factory is checked.

Each stall records a one-line cause in the learning log. If the same cause
appears in three separate stalls, Tedix proposes one automation fix and links
the stalls as evidence. The fix still goes through normal review. Tedix does
not change your policy on its own.

## Read the morning brief

A coordinator can check the state of all factories with the read-only tool
`get_project_continuity`. Find it in the Tedix CLI tool catalog before you use
it. It returns:

- `stalls`: the factories that have stalled.
- `promises`: each delivery promise.
- `next`: the cursor for the next page.

Pass `next` as `after` until `next` is null. Each promise includes its name, its
period, whether it was kept or missed, how many results were delivered against
how many were required, and a link to its project. The tool does not restart
anything or take any action.

A morning brief should include a short **Promises kept/missed** line that names
each affected factory with its counts and link. For example:
"Promises kept/missed: 3 kept, 1 missed. Daily delivery for Example Factory
delivered 0 of 1 result, link."

To confirm a recovery, check the Work items and their run receipts. Do not infer
that work is done from a request being accepted or from local log files.

Updating an installed coordinator skill and checking its next scheduled brief
are separate steps. Publishing this page does not update an installed skill.
