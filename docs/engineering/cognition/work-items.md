---
summary: "Work factory invariants: Work Items, admission, Attempts, settlement, approvals, and interactions"
read_when:
  - Updating Work Item, case (epic), approval, interaction, admission, attempt, resource, budget, settlement, or fleet behavior
  - Designing coding or non-coding work for humans, tedis, or external agents
  - Changing how Work gets selected, placed, paced, paused or run
title: "Work factory"
---

# Work factory

One artifact-neutral factory for bounded organizational outcomes. Portfolio
state, specification, execution permission, coordination, and external
projections have independent lifecycles; no provider, runtime, transcript, or
UI view is a second source of truth.

**Admission is the only gate; settled means done.** There is no evidence gate
between settlement and completion, and a review only where the Work Item's
`reviewPolicy` asks for one. Read
[minimal-gates-over-pre-proof](../../../decisions/minimal-gates-over-pre-proof.md)
before adding one.

Code: `packages/db/src/queries/work-items/` (persistence and invariants),
`packages/api-contract/src/contracts/work-items.ts` and `packages/api-contract/src/schemas/work-item-*.ts`,
`apps/api/src/rpc/routers/work-items/` and `work-approvals.ts` (derive the
authenticated principal; never trust actor input).

## Records

| Question                                  | Record                                     |
| ----------------------------------------- | ------------------------------------------ |
| Why are we investing?                     | Objective, project                         |
| Which push of work, and what is due?      | Case (epic): owner, target date, proof     |
| What bounded outcome must be produced?    | Work Item                                  |
| May a specific executor act now?          | Derived readiness plus immutable admission |
| Which scarce capacity is held?            | Resource and budget reservations           |
| What is executing?                        | Fenced Attempt                             |
| What must another principal answer or do? | Typed interaction and immutable response   |
| Which exact proposal was approved?        | Approval proposal and decision             |
| What did the executor do?                 | Attempt settlement (with commits)          |
| Who agreed or disagreed afterwards?       | Credential-derived Work events             |

Never infer project health from percentage done, a deployed surface from a
settled Attempt, or permission from an assignment label. Project health is an
immutable judgment by an accountable principal. A case's `proofRef` never
substitutes for its linked work. Closing a case does not complete its items.
Todo, Kanban, and Gantt are views over the same rows.

A Work Item's disposition (`proposed` → `accepted` → `completed` | `cancelled`)
is independent of execution. Acceptance fixes one plain-language
`doneLooksLike`; delegated Work also carries `taskContract` terms
(`WorkItemAcceptanceContractSchema`). No `workKind` requires Git.

### Recurring Work

A project can file the same Work Item every month, such as `Meal receipts
{month}`. Each template lives in the project's `metadata.recurringWork`
(`RecurringWorkTemplateSchema` in `packages/api-contract/src/schemas/work-attention.ts`)
and is set with `update_project`; metadata is replaced as a whole, so send the
project's other keys back unchanged. The hourly `recurring-work` platform cron
(`apps/api/src/jobs/recurring-work.ts`) files one proposed item per template
and month from `dayOfMonth` (UTC) on, with `{month}` replaced by the period
(`November 2026`) and the done-when appended to the description. The item's
`sourceIntentId` is `recurring:<projectId>:<key>:<YYYY-MM>`, so a month is
never filed twice. Accepting the item stays with its owner.

Use `firstPeriod` (`YYYY-MM`) to begin after any months already filed by hand.
Optional `startMonthOffset` (0–12) and `startDayOffset` (0–27) set the item's
`startAt` from the first day of its period in UTC. For example,
`startMonthOffset: 1, startDayOffset: 0` starts a November item on December 1.
Filing still follows `dayOfMonth`; an offset changes when work starts, not
which period is filed. Without offsets, `startAt` remains unset. Maintenance
without a project objective keeps its maximum 30-day purpose window; deferred
starts beyond that window require a project objective. `{month}` also expands in the
description and done-when.

## Readiness and admission

Readiness, scheduling, and admission share one eligibility evaluator, and hard
eligibility precedes ranking:

```text
eligible = accepted AND purpose_active AND dependencies_satisfied
       AND capability_satisfied AND authority_satisfied AND approvals_satisfied
       AND risk_policy_satisfied AND resources_available AND budget_available
       AND no_active_attempt
```

A rank never compensates for failed eligibility. Unknown or truncated facts
fail closed (`factsTruncated` returns `evaluation_required`); `graphTruncated`
only means critical-path ranking is partial. `work clusters` waves grant
nothing.

**`start` is the only operation that grants execution.** In one atomic boundary
it validates the item version, admission-spec revision, executor identity and
capabilities, dependencies, approvals, risk, resources, and budgets; records
the admission; creates reservations; and creates a fenced Attempt. Readiness
and scheduler results are advisory snapshots. `tedix work start --worktree`
provisions a worktree only after admission succeeds; a provisioning error does
not roll back admission.

Resources and budgets: active reservations never exceed pool capacity, and
reservation plus consumption never exceeds the most specific budget envelope.
Edits are exact-version CAS, never last-write-wins. Resource keys match exactly:
the server infers no path conflicts, so actors touching the same thing must use
the same key. Only owner/admin users write pools or budgets; an executor that
can raise its own ceiling has no ceiling.

## Attempts

At most one active Attempt owns a Work Item:
`accept → admission → start → heartbeat → settle → complete`.

- **Fence.** Every Attempt-owned mutation proves the current Attempt, executor,
  immutable session, and live lease in the same statement as the write, so a
  revived stale executor cannot mutate state.
- **Lease.** Expiry takes effect before it is materialized: reads ignore an
  elapsed lease and heartbeat/settle reject it. The next `start` marks it
  `expired`, releases resources, settles the budget to committed spend, and
  creates a new Attempt. There is no revive or late settle.
- **Delegated runs** bind their Attempt once and renew the lease inside the
  runtime, including during quiet tool or model waits.
- The CLI's cached Attempt id is a lookup pointer; the server is checked on
  every call.

Durable execution does not give exactly-once external effects. Provider writes
still need idempotency keys, final-state readback, and compensation.

## Settlement and completion

`settle` records the outcome, a summary, and the commits that produced it
(`metadata.settlement.commitShas`), and retires reservations. The CLI resolves
each sha in the local checkout before recording it. `complete` is one
idempotent call guarded by the concurrency CAS (accepted, expected version, no
active Attempt); `work.completed` is written in the same `db.batch()`. The API
first checks [who may complete](../../public/how-work-is-organized.md#who-completes-a-work-item),
and Work handed in for approval waits for its assigned reviewer.

Wrong claims are corrected afterwards, not pre-proven:
Credential-derived observations live in `work_events`; corrections retain the
original identity and creation time while appending the changed stance. Only
the latest stance per principal applies. An executor may contradict its own
claim; agreeing with the same canonical party adds no independent credit.
Ordinary comments never become independent verification.

`work_evidence` remains optional telemetry. Explicit observations use the
comment endpoint's `observation` input. Settlement is not proof of deployment.

Coding commits link through one contiguous final trailer paragraph:

```text
Work-Item: <uuid>
Agent-Session: <harness>:<immutable-session-id>
```

A repository state never grants execution; only admission does.

**Artifacts repositories.** `startAttempt` may create or fork one per-Attempt
Cloudflare Artifacts repository
(`apps/api/src/services/work-artifacts-repository-provision.ts`) after admission. Write tokens never enter the database,
logs, or responses. Any failure yields `repository.status: "unavailable"` and
never falls back to a shared repository; callers must check it. Settlement may
attach a `repositoryLifecycle` receipt (merge into `github_main`, deployment
observation); these are checkable claims, not gates. Artifacts does not replace
the GitHub `main` ledger, trailers, the pre-push gate, or live verification.

## Interactions and approvals

**Interactions** (`question`, `input`, `handoff`, `coordination`) target one
concrete user, tedi, or external agent; untargeted or team pseudo-targets are
rejected. Resolution is fenced so concurrent responders produce one winner. An
interaction may unblock work but never approves or completes; comments are
never parsed as responses. Inbox (exact target, `canRespond`), outbox (own
requests, `canCancel`), and the owner/admin audit ledger (neither) are separate
projections. Notifications are hints; reload before acting.

**Admission approvals** bind `workItemId`, `workItemVersion`, an `authorityKey`
(the item's `requiredAuthorities` plus server-derived `risk:high` /
`risk:critical` and the organization approval policy's `policy:` keys), and a designated approver. Admission consumes only an approved
proposal for the same revision and exact key.

- Self-approval is rejected; external agents cannot decide.
- Stale, expired, rejected, or cancelled proposals cannot be revived; let an
  unavailable approver's proposal expire and propose again.
- Only a `policy:` key names its approver. Any other authority key does not
  enforce approver type; a human-only decision must designate a human.
- A harness subagent is context isolation inside its parent's Attempt, not a
  Work principal.
- Before accepting a required authority, make sure an active principal other
  than the requester can approve, or the item can never be admitted.

| Step                                      | Non-human alone?        | Rule                                                                  |
| ----------------------------------------- | ----------------------- | --------------------------------------------------------------------- |
| Create, comment, open an interaction      | Yes                     | Any verified active actor (`verifiedActiveWorkActor`)                 |
| Accept the specification                  | Yes, with `work:accept` | Owner/admin users unscoped; tedis and agents need `WORK_ACCEPT_SCOPE` |
| Start, heartbeat, settle an Attempt       | Yes                     | Tedi or verified external-agent session; users cannot execute         |
| Complete                                  | Its own succeeded run   | Also owner, steward, owner/admin or the owner's lead agent            |
| Observe; propose an approval              | Yes                     | Once per principal; any principal                                     |
| Decide an admission approval              | Not an external agent   | Designated user or tedi distinct from the requester                   |
| Cancel                                    | Own untouched proposal  | Owner/admin, delegated project operator, or a management grant        |
| Replace admission spec; pools and budgets | No                      | Owner/admin user                                                      |

A project's lead tedi can also cancel an item that has not changed for seven days,
with a reason (`steward-policy.ts`).

`requireActivePrincipal` checks every designated principal against the item's
organization; approvers never act across organizations.

## Parallel work

Parallel work uses distinct Work Items and Attempts. Waiting for approval is a
proposal, waiting for input is an interaction, and a model turn is never held
open as a lock. Disjoint files in separate worktrees run in parallel; a shared
file or contract takes an exclusive `file:<repo>:<path>` key; a feature
spanning files takes one `feature:<repo>:<name>` pool; a shared production
surface or migration builds in parallel with one activation owner.

The fleet control tower is a bounded derived projection: census counters count
every row, `attention.actions` only actionable pressure. It grants nothing, and
an empty queue does not mean every item is healthy.

Do not repeat an unchanged failed plan: read the Attempt, rejection,
interaction, and events, then change the plan or open an interaction. A
conflict means recompute from current state, never bypass the fence.

## Where each run decision lives

The [glossary](../../public/how-work-is-organized.md#work-run-glossary) defines
the names. A preference or a winning score never opens an Attempt; admission
checks the actual executor and current Work state at start. Keep each decision
in one place. Paths without a folder are in `packages/cli/src/`.

| Decision or part      | Code                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduler · Admission | `packages/db/src/queries/work-items/admission-evaluate.ts`; machine capacity in `scheduler-admission.ts`                                                      |
| Scheduler · Placement | `scheduler-placement.ts`, `chooseTool` in `apps/api/src/rpc/routers/tool-choice-choose.ts`, `pickRoute` in `packages/api-contract/src/utils/routing-score.ts` |
| Scheduler · Pacing    | `scheduler-pacing.ts`, `paceReason` in `routing-score.ts`                                                                                                     |
| Scheduler · Priority  | `packages/db/src/queries/work-items/scheduler-readiness.ts`; pausing for urgent Work in `scheduler-preemption.ts`                                             |
| Scheduler · Lifecycle | `runner-serve.ts`, `work-runner.ts`, `lane-process-recovery.ts`                                                                                               |
| Host agent            | `host-agent.ts`, `supervise-runners.ts`                                                                                                                       |
| Runner                | `runner-run.ts`, `lane-heartbeat.ts`                                                                                                                          |
| Session               | `session-run.ts`, `agent-runtime.ts`, `agent-adapter.ts`                                                                                                      |

Organization choices are Postgres rows: the runner policy
(`runner_policy_revisions`) and routing profiles (`routing_profiles`, applied
organization, then project, then owner). A policy entry cannot install a
command or grant access on a machine. A new adapter, or a change to ranking,
sampling or pacing, needs a code release. When policy moves to another
installation, rebind provider ids and secrets and remap project and owner ids.
Stored keys, log paths and `metadata.routing` keep their older names so old
runners and receipts stay readable.

## Bounded recursive delivery

A delivery lead can divide one accepted outcome into child Work Items through
`parentWorkItemId`. Start with one lead, one implementation child, and one
verification child, executed sequentially. Each child keeps the original goal,
its narrower acceptance criterion, its execution limits, and the parent link.
The lead assesses the original outcome after reading the child results;
completing children does not complete their parent.

Use the existing dispatcher for independently executing children. Each obtains
its own Agent-Session, admitted Attempt, and isolated checkout. A harness
subagent instead works inside the lead's Attempt and does not own a second
Attempt. Never send the same task through both paths.

The local supervisor already runs dispatchers and an explicitly configured
periodic Lead duty. An active lead can read the exact child's Work and Attempt
until it finishes; an unattended lead needs an existing configured continuation.
The delegation prompt hook supplies status on the next prompt, but does not
wake an idle session. User-answer delivery is not an agent-result channel.

Hierarchy is context, not an inherited permission or spending limit. Admission
loads budget envelopes for the organization, project, case, or exact Work;
it does not traverse parent Work. Use an authorized common project or case
envelope when several children must share a spending limit. Registered
`laneExecution` policies check attempt counts, actual delegation depth,
executor pricing, and reserved verification capacity. A governed descendant
must retain its ancestor's shared budget and resource references and cannot
weaken its limits. Depth starts at the first governed Work, and ancestry
reads are bounded. These checks do not establish verifier independence or a
hard provider spending cutoff; the lead assigns a separate verifier and
records the evidence.

For a first pilot, record the child count, order, retry allowance, and stopping
conditions on the parent. Do not let children delegate again. Keep constraints
enforced by admission distinct from limits followed by the lead. Record actual
dispatch, admission, result, and parent-assessment evidence separately; a
healthy runner or a launch receipt is not a completed outcome. Proposals to
change the agents' own permissions, budgets, routing, or acceptance criteria
remain separate Work under their existing authorization rules.

## Deliberately not implemented

- A writable universal status mixing portfolio, readiness, execution, and
  approval.
- Comments-as-approval, comments-as-response, or URL-as-completion parsing.
- Provider tasks, transcripts, or Artifacts repository state as execution
  authority.
- Unbounded fleet reads, client-side full-board scheduling, or capacity edits
  without a version fence.
- All-to-all agent chat as a coordination substrate.
- A pre-proof gate, verifier, or required receipt without a real failure it
  would have caught.
