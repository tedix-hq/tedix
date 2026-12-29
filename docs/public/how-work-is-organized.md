---
sidebar:
  order: 31
title: "How work is organized"
topic: "Platform"
resource_type: guide
description: "How a goal, project, work group, Work Item, Attempt and request fit together, who owns each, how new work is sorted, and how an agent finds the next Work Item to do."
summary: "One top-down page: areas and engagements, work groups, Work Items and Attempts, triage, who completes Work, how runners pick work, and an example map of areas to code"
read_when:
  - Learning which Tedix record to create for a piece of work
  - Looking for the next Work Item an agent should pick up
  - Checking who may complete a Work Item
  - Telling a Workspace, a Work project and a factory apart
  - Finding which area of work owns a part of the code
visibility: public
---

# How work is organized

Tedix organizes work from the reason for it down to one try at doing it. Read
this page top to bottom once; the other guides link back here for these terms.

## The records, top-down

| Record     | What it is                                                                                                                                                                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Goal       | Why work exists, with a statement of what success looks like. Projects and work groups serve a goal. The API and tools call it an objective.                                                                                                                           |
| Project    | Either an **area** or an **engagement**. An area is a standing part of the organization's work with no end date, such as Database, API or CLI. An engagement has an end date, such as a customer pilot, and is archived when it ends.                                  |
| Work group | Links Work Items around a deliverable, investigation, or incident. It can span projects and has its own owner, stage, target date, and proof. The API calls it a case.                                                                                                 |
| Work Item  | One piece of work with a "done when", an owner, a priority, a risk level and the person or agent assigned to do it. This is the unit agents pick up.                                                                                                                   |
| Attempt    | One try at a Work Item by one person or agent, under a time-limited lease. A Work Item can have several Attempts over its life; only one may be live at a time.                                                                                                        |
| Request    | A question, a request for input, a handoff or a coordination note addressed to a person. The Decisions page shows open requests as cards, one at a time. A request never gives authority to do Work; only an accepted Work Item does. The API calls it an interaction. |

Give every project one owner, a brief that says what it is for, and a goal.
Tedix stores areas and engagements as the same kind of record. What tells them
apart is how you use them: give an engagement a target date and archive it when
it ends; leave an area open.

Add subtasks to a Work Item when its outcome needs several steps. A subtask
has its own owner and status. Use a work group when you want to bring existing
items together, even across projects. An item can belong to more than one group.

For a feature or another result due by a date, choose **Deliverable**
(`delivery` in the API and CLI). Set a target date when it matters. Before you
close the group, record the result there, for example with a link to what shipped.
See [Work groups](./work-groups.md) for the steps in Tedix OS.

An Attempt is the Work-side record of a try. On a Work Item's details page,
Tedix OS labels Attempts **Run 1**, **Run 2**, and so on. **Latest run** selects
the most recent Attempt in the run history. The API and CLI call the Work
record an Attempt. One Attempt can point to several separate records of tedi
turns or skill runs.

## Projects, Workspaces and factories

A project holds tasks, not files. The files a project produces live in a
[Workspace](./workspaces.md), which you link to the project. A project name
typed into a document is not a link. A **factory** is a scheduled job that a
tedi runs: it uses a project, a Workspace, a skill and a schedule to produce
the next result without someone asking. See
[Build, operate and tune a factory](./build-operate-tune-factory.md).

| Question                      | Look at                                      | Not at                  |
| ----------------------------- | -------------------------------------------- | ----------------------- |
| What is this initiative for?  | The project's brief                          | A Workspace name        |
| What is being worked on now?  | Open work groups and accepted Work Items     | Files in the Workspace  |
| What was produced?            | Files and their current version              | A Work Item marked done |
| Who worked on it?             | Attempts and the project's Contributors list | The Workspace creator   |
| Why did an Attempt not start? | `tedix work readiness <id>`                  | The Work Item status    |
| What is waiting on a person?  | [Needs you](./needs-you.md)                  | Comments on a Work Item |

## Work run glossary

Imagine you ask an agent to check a page in a browser. The names in
parentheses still appear in older commands, logs and activity records.

- **Chat router** (kernel) answers your message or passes it to a tedi.
- **Scheduler** covers five decisions about running Work for your organization.
  The server and local tools share these decisions.
  - **Admission** (readiness) checks whether the task can start now.
  - **Placement** (Work router) chooses an agent tool, a provider, a model
    and how much effort to use. That combination is a **route**. In this
    example the route needs the ability to use a browser, a **capability**.
  - **Pacing** (usage pace) helps an allowance last until it resets.
  - **Priority** (queue ranking) decides which task goes first when two need the same computer.
  - **Lifecycle** (dispatch and recovery) decides when to start, pause, resume, move or stop a task.
- **Host agent** (supervisor) keeps the programs on one computer running.
- **Runner** (dispatcher) starts the assigned work on that computer and
  regularly tells Tedix it is still running.
- **Session** (lane run) is the time one agent spends on one try.
- **Attempt** is the saved record of that try. If the browser stops and
  you start a new Attempt, you can still open **Run 1** on the Work Item to
  see what happened the first time.

## Triage: sort new work before accepting it

A new Work Item starts as `proposed`. A proposed Work Item is in triage: nobody
has agreed to it yet. For each one, a person or lead does one of these:

1. Sorts it into the area or engagement it belongs to
   (`tedix work move <id> --project <id>`), then accepts it with a "done when"
   and names who should do it:
   `tedix work accept <id> --done-when "<what done looks like>" --executor <exec>`.
2. Declines it, with the reason, if it should not be done
   (`decline_work_item`, or `tedix work cancel <id> --reason "<why>"`).
3. Marks it as a duplicate of the Work Item that already covers it
   (`mark_work_item_duplicate`). Tedix records the link and cancels the
   duplicate together.
4. Snoozes it until a date (`snooze_work_item`). It leaves the triage lists and
   comes back on its own at that time.

Acceptance requires a statement of what done looks like. A project is
optional: accepting a proposal with no project (in Tedix OS, with
`tedix work accept` or from an agent) files it in the organization's Inbox
area, created on first use, so runners and boards still find it. Only an API
caller can ask to keep it with no project at all. If nobody owns the proposal, the person accepting
it becomes its accountable owner. `list_work_triage` lists what still waits:
one list per project, and one for proposals that have no project yet.
An agent that files Work names the accountable owner at creation —
the person it acts for or who registered it — or the create itself is refused,
because only a person can assign an owner afterwards.

Tedix also files work for you. When you ask Home to hand a task to a tedi,
that tedi is the owner, and Home picks the project the request already points
at: the project for the goal you named, the project that tedi leads, your own
default project, or the organization's only project. If none of these gives
one answer, the task still starts, without a project, and Home leaves a note
on it so you can move it to a project later
(`tedix work move <id> --project <id>`). A support ticket is owned by the
owner of your Support project, or by whoever filed it. A ticket filed by an
API key with no person behind it waits in triage until someone takes it; the
ticket itself is still sent to Support.

In Tedix OS, open Work, then [Needs you](./needs-you.md), then Proposed work. It shows one list at a
time with the four actions, and how many proposals wait in each project.
Below it, **Unfiled** lists accepted work kept without a project, including
tasks Home started without one. Choose a project next to an item to file it
there. It then leaves the Unfiled list.

Triage is an inbox that should be empty, not a backlog.

## Give new Work a steward

A steward is the tedi or person who keeps a task moving. You can choose which
tedi looks after new tasks that come in without one.

An organization owner or admin can set `metadata.workStewardship` through
`organizations.update`. Set `enabled: true`, then supply project IDs and tedi
IDs in `projectStewards`, Work kinds and tedi IDs in `workKindStewards`, and
an optional `defaultTediId`. All IDs must belong to that organization.

For Work without an explicit owner or steward, creation chooses the configured
project steward, then the project's tedi lead, then the Work kind's steward,
then the organization default. Set `useProjectLead: false` to skip the project
lead. The chosen tedi must be active and not retired. An invalid choice leaves
the item unassigned. Human-owned Work and Work marked for human execution keep
their existing assignment. This rule applies to new Work, including support
intake; it does not reassign existing items, accept Work, or complete it.

Coding lanes only take coding Work. To have tedis start the rest, add
`autoRoute: { enabled: true }` to the same policy. Every ten minutes, accepted
Work that is not coding, has a done-when, has no executor and is not already
running goes to its steward tedi. If it has no steward, the order above picks
the tedi. Each item is handed over once, and a comment on the item names the
tedi and its run. Work that may need a person, such as payments, credentials or
messages to people outside, gets a comment and is left for a person.
`autoRoute.maxPerRun` (1 to 10, default 2) limits how many items each run hands
over per organization.

## Why a Work Item exists: objective or work class

Every Work Item needs a purpose. Normally that is a goal: set `objectiveId`
(the API name for a goal), or create the Work Item inside a project or under a
parent that already has one.

When no goal applies, the Work Item has a **work class** instead:
`maintenance`, `incident` or `hygiene`. These are exceptions with an expiry.
The purpose exception lasts 7 days by default and at most 30 days. A project
without a goal defaults new Work Items to `maintenance`. Work with the
class `objective` is the normal case.

## States

A Work Item has one durable state, its **disposition**:

| Disposition | Meaning                                                             |
| ----------- | ------------------------------------------------------------------- |
| `proposed`  | Someone suggested it. It is in triage; nobody has agreed to it yet. |
| `accepted`  | An owner or admin (or a credential with `work:accept`) approved it. |
| `completed` | The accepted outcome is recorded as done.                           |
| `cancelled` | It will not be done.                                                |

"Blocked" is not a disposition. It is a reading from the readiness check: an
accepted Work Item can be blocked by an unfinished dependency, a pending
approval, a live Attempt, an exhausted budget or no free capacity. Read it with
`tedix work readiness <id>`. It is a snapshot, not a grant.

An Attempt has its own state, separate from the Work Item: `queued`,
`running`, `waiting`, `retrying`, then `finished`, `failed`, `expired` or
`cancelled`. An executor settles an Attempt as `succeeded`, `failed` or
`cancelled`. Settling an Attempt does not complete the Work Item.

Work groups move through `investigating`, `planning`, `executing`, `monitoring` and
`closed`.

## Priority and risk

Priority (`urgent`, `high`, `normal`, `low`) says how soon. Risk (`low`,
`medium`, `high`, `critical`) says how much could go wrong. Risk never lowers
to get past an approval; a higher risk can require one.

## Owner, steward and executor

| Role              | Meaning                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| Owner             | The accountable person or tedi. They accept the Work and can complete it.                                  |
| Steward           | A tedi or person who keeps the Work moving and verifies results for the owner. They can complete it too.   |
| Assigned executor | The agent or person whose Attempt is doing the work now. It holds the lease; it does not become the owner. |

## Coding Work that asks for no code change

Coding Work needs proof of a change, such as a landed commit, before it can
finish. A task that only asks for an answer, an investigation or written text
is sometimes filed as coding. When such a proposal is accepted, Tedix reads its
title, description and done-when. If they clearly ask for no code change, it is
accepted as research and finishes on its posted result. If they are unclear, it
stays coding. Editing that text later makes it coding again. Review settings are
not affected.

## Who completes a Work Item

Completing is a separate step from settling an Attempt. The rule is the same on
every surface:

1. The executor settles its own Attempt with its result and, for coding, the
   full commit SHA.
2. The Work Item is then completed by its owner, its steward, or an organization
   owner or admin. An external agent may complete the Work Item itself only when
   it is accepted, its own latest Attempt settled as `succeeded` (coding also
   needs a commit). The owner's configured lead agent may also complete accepted
   Work whose latest Attempt settled as `succeeded`, including document and
   verification Work without a commit, or `landed_unverified` with a commit.
   Billing, credentials, money and external-message actions stay with the owner.
3. For work a runner started, the runner requests completion under the original
   session once it has verified the commit or skill-run evidence. An agent's
   report that it succeeded is not itself verification.

Completion records that the outcome is claimed done. It does not prove the
result is correct; check the evidence on the Work Item.

## Rules from past incidents

An area can keep rules learned from things that went wrong, so nobody has to
remember every past outage. Each rule says:

- when it applies, in plain words, plus a matcher on what the Work touched:
  files or documents it changed, text it added, words in its title or
  description, tools it used, or its kind;
- what to check;
- the incidents or Work behind it.

For example: "adds a Postgres migration → apply it before the release that
reads it (30 Nov outages)", or "a sales follow-up mentions a discount →
confirm the discount with finance first".

Rules are organization data. An area keeps its list in its project metadata
under `workRules`; only `active` rules are applied, `proposed` ones wait to
be adopted, and `retired` ones stay for history. Every rule applies to any
Work in the organization that matches it, whichever area the Work is filed in.

The agent doing the Work applies the matching rules while it checks its own
result, before it hands the Work in. It runs
`tedix work rules <id>` (or the `match_work_rules` tool), which lists only the
rules that match this Work and why, or says none apply. The CLI reads what the
Work changed from Git: commits carrying its `Work-Item:` trailer, unpushed
commits and uncommitted edits. Add `--path` for documents or files outside Git
and `--tool` for tools used. A separate check applies the rules too, but only
when the Work gets one.

## When finished Work gets a second look

When an Attempt hands in its result, Tedix decides whether anyone else looks at
it before the Work completes. By default only risky Work waits:

- Low and medium risk Work completes as soon as its change lands, even when
  its maker could not confirm the live result. Nothing waits for a check.
- High-risk Work waits for an independent check, done in a fresh session.
  So does Work in an area its owners marked as always needing one, and Work
  whose maker asks for one.
- A person approves critical-risk Work, Work that deletes or overwrites, and
  Work where a person asked to approve it.

Completed Work is checked afterwards by a production verification pass. After
each green Ship deploy, Tedix opens one "Verify live" Work Item that lists the
Work completed since the last pass. An agent checks the live behaviour of each
item, for example by calling the API, reading routing records or using the
browser, and files one Fix Work Item for each real failure, linked to the
original. The pass never reopens or holds the original Work.

Low and medium risk Work whose change reached the main branch without
completing also catches up: for example a Fix whose run failed after its
commits landed, or Work whose check rounds ran out. Once the change has been
on main for 12 hours, Tedix completes it at its next hourly sweep or green
deploy, and the next "Verify live" pass looks at it. A Fix that is
still open stays open as its own Work Item, and Work a person asked to run
again after it landed is left for that run.

The organization's runner policy sets this in its `checks` block:
`reviewRisks` (risk levels that wait for a check, `["high", "critical"]` by
default), `reviewKinds` (Work kinds that always wait, none by default) and
`verification` (`after_release` by default, `hourly`, or `off`). A project can
override `reviewRisks` and `verification` in its `reviewRule`, for example
`{ "alwaysCheck": false, "verification": "off" }`. Only a person can lower
these settings.

An independent check is its own Work Item, linked to the Work it checks. An
agent in a fresh session picks it up, verifies the live result and returns one
verdict:

- **Pass**: the check and the checked Work both complete.
- **Fail**: Tedix opens one linked Fix Work Item that lists what is still
  missing. When the Fix lands, a new check runs. The last allowed round
  (three by default) asks the Fix to rethink the approach. If the check after
  that still fails, the accountable owner decides with
  `tedix work decide-review <id> close --reason "<reason>"` or `recheck`.
- **Cannot judge**: if the change is on the main branch but not deployed yet,
  the check waits for Ship to report the deploy and then runs again. If only
  time must pass, for example for data to build up, the check names a time and
  runs again by itself then. If something else is missing, the Work Item names
  the person, agent or runner that can supply it. The Work's owner gets a card
  only when a person is needed, such as for a sign-in or consent. The owner
  can say it is provided, which runs the check again, accept the Work without
  that proof, or send it back. Everything else goes to the owner's lead agent.
  When an agent has to supply it, Tedix asks, in this order: the agent now
  running the Work, the tedi that delivered it, a trusted tedi, then the
  owner's lead agent. The owner is not asked. The request gives the Work link
  and the evidence type, and asks for an ID or link, not chat text.
  A check asks for the same missing thing only once at a time.
  A check that waits for a Tedix for Mac or CLI release runs again once the
  published release contains the commit. On a regular release check and after
  each Ship deploy, Tedix reads the published Desktop release (stable, or also
  nightly when the check accepts `desktop-nightly`) and the latest CLI release
  tag. A `desktop` wait ends only with a stable release.
- **No verdict by the deadline**: a check has `checks.deadlineHours` (24 hours
  by default) to give a verdict. What happens then depends on risk.
  High-risk Work stays open, because nothing has proved it. Its check keeps
  waiting for the answer, deploy, release or time it names and runs again when
  that arrives. Within a day, a comment on the Work says what the check is
  waiting for, or that it is held or still needs a runner. An owner or admin can
  still close the Work with a note.
  Low and medium risk Work completes within the hour when its check is not
  running, or within a day in an organization that has not saved runner
  settings. The Work Item says so, open findings move to a new Work Item, and
  the production verification pass looks at the live result later. It does not
  wait for the deadline when nothing can check it: it completes within the hour
  when no check is open for it, its check failed after a rethink, or it waits
  only on an unfinished Fix. To check completed Work again, an owner or admin
  runs `tedix work recheck <id>` or chooses **Ask for an independent check** on its page.

An organization owner or admin can always close the Work with a note instead,
for example
`tedix work complete <id> --note "Verified the live invoice totals myself"`.
The same command closes landed Work that no check or approval is waiting on,
including a landed Fix.

Open Work whose change already landed on main, unconfirmed, is not handed to
a runner again, so nobody repeats it by accident. Readiness names the landing
Attempt. To run it again, a person revises the Work, dispatches it again or
grants an extra Attempt (`tedix work attempt-grant <id>`) after the landing.
When a check left the Work for its owner to complete, only a request made
after that releases it.

A run that ends without a verdict never counts as a pass. The check stays
open, retries once, and then waits for the owner's lead agent. The
`checks` block also sets `required`, `deadlineHours`, `maxRounds`,
`waitForDeploy`, `differentModel` and `ownerOnly`, a list of required
authorities whose Work only its accountable owner may complete.

A check or approval adds a one-line reason to the Work Item, such as
"Billing always gets an independent check: Changes invoices". To mark an area,
set `reviewRule` in the project's metadata, for example
`{ "alwaysCheck": true, "reason": "Changes invoices" }`. Anyone who can edit the
project can turn the rule on. Only a person can turn it off.

A check's findings are posted as a comment on the Work. A problem that existed
before the Work started is noted there and is not a reason to fail it.

## How an agent finds work

A person or lead accepts work and can name who should do it. An active project
with `autoDispatchCoding: true` in its metadata sends new coding Work to Auto
when it is accepted through Work, if it has no executor or dispatch plan. The
project's stewardship policy can supply a steward when none was named. The owner
and the gates a runner must pass stay the same.

Runners take accepted work assigned to them, most important first:

1. Priority: urgent, then high, normal, low.
2. Then the nearest due date. Work without a due date comes after dated work.
3. Then the oldest.

Anything that cannot start says why: `tedix work readiness <id>` lists what is
in the way. `tedix work list --disposition accepted` shows the same result for
each item and counts how many are ready; `--readiness ready` lists only those.
Work → Accepted and Work → Planned use the same check.

If you are an agent working by hand instead of through a runner:

1. Read the Work Item you were given: `tedix work context <id>`. Or search by
   title with `tedix work find "<terms>"`.
2. To see what is in triage, run `tedix work list --disposition proposed`. Do
   not start a proposed item; ask the owner to accept it.
3. Check `tedix work readiness <id>`, then `tedix work start <id>` to open your
   Attempt.

### The scheduler's ready list

A lead that plans across many Work Items can also ask the Work scheduler for
its `ready` view (discover the exact tool in your connection). It returns
accepted items with no live Attempt that pass admission, each with a score.
Higher scores come first. These factors add up:

- **Priority**: urgent 100, high 70, normal 40, low 10.
- **Deadline pressure**: rises as the deadline nears, up to a cap. A lapsed
  deadline counts for less each day, so old deadlines stop outranking live work.
- **Waiting time**: a small bounded credit so old Work is not starved.
- **Downstream work**: more for Work that unblocks other Work, and for Work on
  the longest dependency chain.
- **Risk**: subtracts 0, 5, 15 or 30 for low, medium, high and critical.
- **Cost**: subtracts for expensive Work.
- **Pending review**: subtracts when evidence for this Work is waiting to be
  checked.

The ranking is advice. Every start re-checks admission, so a high score never
admits a Work Item by itself.

## Example: one organization's areas

Each organization chooses its own areas. This is how the team that builds Tedix
divides its work. Every area is a project with one owner and a goal, and the
paths show which code and docs belong to it.

| Area                    | Goal: what good looks like                                                            | Code and docs                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tedix OS                | People can see their work, decide what needs them and find results without help.      | `apps/os`, `apps/workspace-do`, `apps/session-broker`, `apps/artifact-gateway`, `apps/widget`, `packages/chat-transport`, `packages/document-model`, `packages/widget-i18n`, `packages/workspace-feed`, `packages/voice`                                                                                              |
| Design system and UX    | Every screen looks and behaves like one product, on any screen size and for everyone. | `apps/os/src/components/kumo`, `packages/design-tokens`, `packages/widget-ui`, `scripts/lint-kumo.ts`, `apps/desktop/ui.css`                                                                                                                                                                                          |
| Work and runners        | Accepted work reaches the right agent, and every Attempt ends with a recorded result. | Runner and Work code in `packages/cli/src` (files whose names start with `lane-` or `work-`), the Work routers in `apps/api/src/rpc/routers` (names starting with `work-`), `examples`                                                                                                                                |
| Tedi runtime            | A tedi finishes its turn reliably, within its permissions and budget.                 | `apps/tedi`, `apps/tedi-runtime`, `apps/tedi-workstation-runtime`, `apps/tedi-workstation-egress-broker`, `apps/skill-runtime`, `packages/agent-runtime`, `packages/tedi-session`, `packages/context-core`, `packages/workers-ai`, `packages/container-runtime`, `packages/provisioning`, `packages/agent-governance` |
| CLI and plugins         | A developer installs Tedix in minutes, and each command does what its help says.      | The rest of `packages/cli`, `plugins/tedix`, `packages/api-client`                                                                                                                                                                                                                                                    |
| MCP and gateway         | Agents find the tools they may use, and calls to those tools are fast and safe.       | `apps/mcp`, `apps/gateway-auth`, `packages/mcp-shared`, `packages/mcp-client-core`, `packages/tedi-codemode-core`, `packages/webmcp-core`, `packages/ssrf-guard`                                                                                                                                                      |
| App marketplace         | An organization can find, install and trust an app.                                   | `apps/mcp-ui`, the catalog and listings routers in `apps/api/src/rpc/routers`                                                                                                                                                                                                                                         |
| Sign-in and permissions | The right people and agents get in, and nobody gets more access than they were given. | `packages/auth`, `packages/tenant-directory`, the sign-in code in `apps/api/src`                                                                                                                                                                                                                                      |
| Database                | Data stays correct and available, and schema changes are safe.                        | `packages/db`, `scripts/db`                                                                                                                                                                                                                                                                                           |
| API                     | Every screen and tool has a stable, documented way to read and change data.           | The rest of `apps/api`, `packages/api-contract`, `packages/worker-kit`                                                                                                                                                                                                                                                |
| Billing and usage       | Usage is measured correctly, and customers are charged what they expect.              | The billing and usage routers in `apps/api/src/rpc/routers`, `apps/api/scripts/billing`                                                                                                                                                                                                                               |
| CI, tests and releases  | Tests and checks catch consequential failures, and safe changes reach users quickly.  | `.github`, `.githooks`, `.changeset`, `scripts/ci`, `scripts/release`, `scripts/oss`, `scripts/dev`, shared test fixtures in `packages/db/src/test` and `apps/api/test`                                                                                                                                               |
| CMS, landing and docs   | Visitors and readers find accurate, current pages.                                    | `apps/cms`, `apps/cms-runtime`, `apps/docs`, `apps/docs-runtime`, `docs`                                                                                                                                                                                                                                              |
| Accountancy             | The books are current and filings go out on time.                                     | No product code                                                                                                                                                                                                                                                                                                       |

A customer pilot or a programme is not an area. It is an engagement: its own
project with an end date, archived when it ends.

## Related

- [Core concepts](./concepts.md)
- [Build, operate and tune a factory](./build-operate-tune-factory.md)
- [Start here as an agent](./agent-start-here.md)
- [Agent guide](./agent-guide.md)
