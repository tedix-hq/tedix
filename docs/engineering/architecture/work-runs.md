---
title: "How Work runs"
summary: "Current Work execution paths, names and ownership, and the boundary between organization settings and shared code"
read_when:
  - Changing how Work gets selected, placed or run
  - Mapping an old CLI or log name to the Work run glossary
---

# How Work runs

**Names approved.** Use the previous names below to find code and read
existing records during the staged rename. Stored keys stay unchanged.
See the [plain-language glossary](../../public/how-work-is-organized.md#work-run-glossary).

## Follow one task today

Suppose someone asks Home to check a page in a browser. The chat router can
answer or send the request to a tedi. If the task becomes a Work Item, the
accepted outcome stays with that item. Chat routing ends before the choice
of coding tool. A Work Item created directly can skip chat altogether.

For automatically routed Work, the CLI runner builds a menu from the
policy and what this machine can run. The API filters and scores the offers
and records the decision. A preference or a winning score cannot open an
Attempt. At start, admission checks the actual executor and current Work
state. The runner keeps the lease alive while the agent runs, then
records the result. A later retry gets its own Attempt.

## Where a decision belongs

The **Scheduler** describes five decisions about Work for one organization.
Today the ready list is advisory and the decisions are spread across the
API, database queries and CLI. Keep the previous names as aliases in their
original contexts. There is no single old name for the whole Scheduler.

| Approved name         | Previous name or alias to keep                                | One responsibility                                                                                 | Where to look today                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scheduler · Admission | Work readiness, admission, machine admission                  | Decide whether this executor may start now, including capacity, memory, rate and allowance limits. | `packages/db/src/queries/work-items/admission-evaluate.ts` and `packages/cli/src/scheduler-admission.ts`                                                                          |
| Scheduler · Placement | Work router, `agentTurnTriage.chooseTool`, `choose_work_tool` | Select a capable harness, provider, model and effort.                                              | `packages/cli/src/scheduler-placement.ts`, `chooseTool` in `apps/api/src/rpc/routers/tool-choice-choose.ts` and `pickRoute` in `packages/api-contract/src/utils/routing-score.ts` |
| Scheduler · Pacing    | usage pace, weekly reserve, credit pace                       | Decide how quickly a shared allowance or credit balance may be spent.                              | `packages/cli/src/scheduler-pacing.ts`, `scheduler-placement.ts` and `paceReason` in `routing-score.ts`                                                                           |
| Scheduler · Priority  | scheduler ready list, queue ranking                           | Choose who goes first, including when urgent Work should take another task's place.                | `packages/db/src/queries/work-items/scheduler-readiness.ts` ranks candidates today. Preemption is proposed.                                                                       |
| Scheduler · Lifecycle | dispatch, recovery, run control                               | Decide when to start, pause, resume, move or stop an execution.                                    | `packages/cli/src/runner-serve.ts`, `work-runner.ts`, `lane-process-recovery.ts` and `supervise-runners.ts`                                                                       |
| Host agent            | supervisor, `tedix supervise`                                 | Keep this machine's processes healthy.                                                             | `packages/cli/src/host-agent.ts` and `supervise-runners.ts`                                                                                                                       |
| Runner                | dispatcher, `tedix lane serve`                                | Carry out the assigned Work under its lease, including heartbeats and settlement.                  | `packages/cli/src/work-runner.ts`, `runner-run.ts` and `lane-heartbeat.ts`                                                                                                        |
| Session               | lane run, Attempt process                                     | Run one agent on one Attempt.                                                                      | `packages/cli/src/session-run.ts`, `agent-runtime.ts` and `agent-adapter.ts`                                                                                                      |
| Attempt               | Attempt (unchanged)                                           | Preserve the record of one admitted try, its executor, lease and outcome.                          | `packages/db/src/schema/work-attempts.ts` and `packages/db/src/queries/work-items/attempts.ts`                                                                                    |
| Chat router           | kernel, Home kernel                                           | Handle a chat message by answering or routing it to a tedi.                                        | `apps/api/src/kernel/`, especially `kernel-process-turn.ts`                                                                                                                       |

Today a runner can be keyed by executor and workspace. Some harnesses
already use one per project. The target is one Host agent per machine
and one Runner per project on that machine. The Host agent reports capacity
and waits for a safe point before restarting for an update. Lifecycle owns
that decision. A Session can end while the Attempt record remains available
for review. Keep the authenticated Agent-Session identity separate from both.

Placement already uses prior Attempt outcomes across the organization.
The proposal extends feedback to the other four decisions. For example,
repeated quota stops should inform Pacing, while a restart that interrupts
Work should inform Lifecycle. Neither implies a poor model choice.

## What an organization can change

| Owner                          | Settings or code                                                                                                                                    | What can move to another installation                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Organization owner             | Versioned runner policy, enabled runners, providers and models, routing rules and menus, `attemptPricing`, `paceReservePercent` and startup credits | Reuse the policy structure and supported routes. Rebind provider IDs and secrets, and check actual prices, balances and limits. |
| Organization, project or owner | Routing profile with a default route, enabled routes and descriptions, applied in that order of scope                                               | Reapply preferences to matching routes and remap project and owner IDs.                                                         |
| Machine owner                  | Installed harnesses, local commands, sign-ins, available memory and capacity                                                                        | Install and authorize the tools on each host. A policy entry cannot install a command or grant access.                          |
| Shared product code            | Schemas, platform defaults, adapter implementations, admission checks, ranking, sampling, pacing calculations and lease enforcement                 | Changing these algorithms or adding a new adapter requires a code release. Tenants choose among the supported options.          |

Keep tenant choices in organization rows. Check the storage path before
assuming D1. [Runner policy queries](../../../packages/db/src/queries/runner-policy.ts)
read `runner_policy_revisions` in the Postgres core. The
[routing profile queries](../../../packages/db/src/queries/routing-mode/profiles.ts)
use `coreTable` for `routing_profiles` with D1 and Postgres schemas.
The shared policy contract is in `packages/api-contract/src/schemas/runner-policy.ts`
and `runner-routing.ts`. Measured outcomes and routing decisions are history,
not portable policy settings.

## Rename in stages

1. The owner approved the map and glossary. The names describe responsibilities
   and do not require a change to the runner policy.
2. The [CLI guide](../../public/cli.md#run-work-on-this-computer) maps
   `host-agent`, `runner serve`, `scheduler placement` and `session run` to
   their earlier names. Both spellings call the same handlers.
3. The [runner log guide](../../public/agent-guide.md#local-runner) lists
   diagnostic aliases. Keep the existing file paths, Work event keys, API
   names and `metadata.routing` so old runners and receipts stay readable.
4. Use the module paths above when changing one responsibility. Compare
   decisions on the same inputs, including a refused start, a depleted
   allowance and an update during a Session. Keep each decision in one place.
