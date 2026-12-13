---
title: "How Work runs"
summary: "Current Work execution paths, proposed names and ownership, and the boundary between organization settings and shared code"
read_when:
  - Changing how Work gets selected, placed or run
  - Mapping an old CLI or log name to the proposed architecture
---

# How Work runs

**Proposal, pending owner approval.** Use the current names below to find
code and read existing records. No command, event or API has been renamed.
See the [plain-language glossary](../../public/how-work-is-organized.md#work-run-glossary).

## Follow one task today

Suppose someone asks Home to check a page in a browser. The kernel can
answer or send the request to a tedi. If the task becomes a Work Item, the
accepted outcome stays with that item. Chat routing ends before the choice
of coding tool. A Work Item created directly can skip chat altogether.

For automatically routed Work, the CLI dispatcher builds a menu from the
policy and what this machine can run. The API filters and scores the offers
and records the decision. A preference or a winning score cannot open an
Attempt. At start, admission checks the actual executor and current Work
state. The dispatcher keeps the lease alive while the agent runs, then
records the result. A later retry gets its own Attempt.

## Where a decision belongs

The proposed **Scheduler** would own Work scheduling for one organization.
Today the ready list is advisory and the decisions are spread across the
API, database queries and CLI. Keep the current names as aliases in their
original contexts. There is no single old name for the whole Scheduler.

| Proposed name         | Current name or alias to keep                     | One responsibility                                                                                 | Where to look today                                                                                                                                                                  |
| --------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scheduler · Admission | Work readiness, admission, machine admission      | Decide whether this executor may start now, including capacity, memory, rate and allowance limits. | `packages/db/src/queries/work-items/admission-evaluate.ts` and `packages/cli/src/lane-machine-admission.ts`                                                                          |
| Scheduler · Placement | Work router, `chooseWorkTool`, `choose_work_tool` | Select a capable harness, provider, model and effort.                                              | `packages/cli/src/lane-local-routing.ts`, `chooseTool` in `apps/api/src/rpc/routers/agent-turn-tool-choice.ts` and `pickRoute` in `packages/api-contract/src/utils/routing-score.ts` |
| Scheduler · Pacing    | usage pace, weekly reserve, credit pace           | Decide how quickly a shared allowance or credit balance may be spent.                              | `packages/cli/src/lane-usage-pace.ts`, `lane-local-routing.ts` and `paceReason` in `routing-score.ts`                                                                                |
| Scheduler · Priority  | scheduler ready list, queue ranking               | Choose who goes first, including when urgent Work should take another task's place.                | `packages/db/src/queries/work-items/scheduler.ts` ranks candidates today. Preemption is proposed.                                                                                    |
| Scheduler · Lifecycle | dispatch, recovery, run control                   | Decide when to start, pause, resume, move or stop an execution.                                    | `packages/cli/src/lane-serve.ts`, `lane-process-recovery.ts` and `supervise-runners.ts`                                                                                              |
| Host agent            | supervisor, `tedix supervise`                     | Keep this machine's processes healthy.                                                             | `packages/cli/src/supervise.ts` and `supervise-runners.ts`                                                                                                                           |
| Runner                | dispatcher, `tedix lane serve`                    | Carry out the assigned Work under its lease, including heartbeats and settlement.                  | `packages/cli/src/lane-serve.ts` and `lane-heartbeat.ts`                                                                                                                             |
| Session               | lane run, Attempt process                         | Run one agent on one Attempt.                                                                      | `packages/cli/src/lane-run.ts`, `agent-runtime.ts` and `agent-adapter.ts`                                                                                                            |
| Attempt               | Attempt (unchanged)                               | Preserve the record of one admitted try, its executor, lease and outcome.                          | `packages/db/src/schema/work-items.ts` and `packages/db/src/queries/work-items/attempts.ts`                                                                                          |
| Chat router           | kernel, Home kernel                               | Handle a chat message by answering or routing it to a tedi.                                        | `apps/api/src/kernel/`, especially `kernel-process-turn.ts`                                                                                                                          |

Today a dispatcher can be keyed by executor and workspace. Some harnesses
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
[routing profile queries](../../../packages/db/src/queries/routing-mode.ts)
use `coreTable` for `routing_profiles` with D1 and Postgres schemas.
The shared policy contract is in `packages/api-contract/src/schemas/runner-policy.ts`
and `runner-routing.ts`. Measured outcomes and routing decisions are history,
not portable policy settings.

## Rename in stages

1. Publish this map and glossary and ask the owner to approve the names. Keep
   code and current interfaces unchanged until that decision.
2. After approval, teach readers the old and new names first. Map each old
   command, flag, API name, log event and routing record to the same behavior.
   Keep stored IDs, event keys and historical records intact.
3. Move one responsibility at a time behind its new name. Compare decisions
   on the same inputs, including a refused start, a depleted allowance and
   an update during a Session. Keep a single owner for each decision.
4. Switch the CLI help, OS screens, docs and new log labels together once
   readers understand both names. Verify an older runner and old records
   still work. Retain the aliases so a rollback needs no data rewrite.
