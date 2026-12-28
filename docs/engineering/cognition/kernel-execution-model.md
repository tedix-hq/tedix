---
summary: "Kernel execution model: pure-router dispatch, route judgment, delegation to tedis, approved writes, cancel, and wake-back"
read_when:
  - Changing Home/kernel turns, delegation, or approved writes
  - Evaluating or configuring Home route judgment (`jev.purposes.homeRoute`)
  - Adding concurrency, raising limits, or changing delegation autonomy
  - Deciding whether something belongs in the kernel or a tedi
title: "Kernel execution model"
---

# Kernel Execution Model

The kernel is a pure router and answerer; it never calls provider tools. Every
live-data read, owned write, and multi-step task is delegated to a tedi with
its own identity, memory, and skills. Rationale:
[agentic-kernel-architecture](../../../decisions/agentic-kernel-architecture.md).

`KernelDOv4` (`apps/api/src/kernel/kernel-do.ts`), one per org via
`idFromName(organizationId)`, runs Home turns. Home is a non-blocking
multiplexer: each turn gets one parent `homeRunId`, delegated work runs
concurrently, and results stream back as they settle.

## Turn Lifecycle

`kernelRuntime.enqueueMessage` persists the user turn, `run.started`, and the
run row, then races `KernelDOv4.processTurn` against a short handler budget:
fast turns return inline, slower ones return an ack with a
`task: { pollWith: "tasks/get" }` handle.

- One route pass writes and streams a Home answer. A second, tool-free answer
  pass runs only when the guard turned another route into `answer_in_home` or
  the answer came back empty (`planKernelRouteWithRecovery`). Failed or
  incomplete output cannot settle as success.
- The terminal patch is conditional (`WHERE status='running'`), so cancel or
  duplicate execution cannot overwrite a terminal state.
- `turn-work.ts` receives dependencies through `KernelTurnWorkDeps` and must not
  import `kernel-runtime.ts` (import cycle).
- The run row's `metadata.kernelRoute` holds the full route decision
  (`routerVersion`, harness version, trace bundle id); `run.completed` carries
  only a compact snapshot with no answer text or tool args.

## Route Judgment

Home can ask Clef to choose the route kind (`HOME_ROUTE_KINDS`) and, for a
delegation or handoff, one target from the visible roster
(`apps/api/src/rpc/routers/kernel/route-decision.ts`). The choice grants no
permission: the route guard, dispatch policy, approval, billing and cancel
checks still apply.

The policy is `jev.purposes.homeRoute` in organization metadata, validated by
`JevSettingsSchema`. Keep the other metadata and Jev purposes when updating it.

- `off` skips judgments. `shadow`, the default, judges beside the router and
  never changes its decision. `enforce` applies a choice only when its
  probability and confidence reach `minConfidence`, for the target too;
  otherwise the full router decides.
- Under `enforce` the server stamps the route and target, and the writer cannot
  change them. Invalid action details get one bounded retry, then a question to
  the user; invented arguments never run.
- `shadowTurns` is a sample target. No code promotes a tenant to `enforce`: an
  operator changes `mode` after checking disagreements against human
  corrections. Agreement with the router is a comparison, not proof.
- Judgments are admitted and metered like any model call. `timeoutMs` starts
  after admission, which has its own deadline.
- Each judged turn logs `kernel.route_decision` and keeps
  `kernelRoute.routeDecision` on its run, without message or answer text.
  Leave out replays, explicit delegations and wake turns when you report it.

## Delegation

- **Auto-dispatch is fail-closed** (`computeDispatchVerdict`): the target needs a
  capability card with scopes, no policy layer may deny it, and the speaker needs
  `approvalAuthority` or a standing policy allow. Otherwise an approval card.
  Capability changes have their own gate
  ([agent-capability-mutation-gate](../../../decisions/agent-capability-mutation-gate.md)).
- **What autonomy can clear** (`resolveDelegationHandoffApproval`): organization
  autonomy, a session allow or the platform default clears the target's
  `requiresApproval`. Only an organization's auto mode (`maxRisk: "high"`) starts
  a high-risk route without a person. A request whose Work is high risk and names
  a human-reserved action still waits for a person, also in auto mode.
- **Children inherit nothing implicit**: only the rendered work order, a
  deterministic idempotency key, and bounded metadata. Never the parent's
  credentials, scopes, tool bindings, or memory; the child hydrates its own.
  Work-order budget caps are advisory; the child's profile budgets apply.
- **Approvals inside a child**: a Code Mode pause emits `approval.requested`,
  the Home run stays `requires_approval`, and the Home card resumes or rejects
  the exact recorded call.
- Limits: `KERNEL_MAX_PLAN_OWNERS`, `KERNEL_MAX_DELEGATIONS`
  (`apps/api/wrangler.jsonc`).

Result delivery:

- **Relay first.** The child's final message is relayed verbatim; LLM synthesis
  is a fallback only for multi-child wakes or children with tool results but no
  final message.
- **Idempotent repair.** A terminal Home run row is enough to (re)write the
  completion message under a deterministic event id
  (`recordHomeDelegationCompletionMessage`).
- **Disposition.** No substantive result settles `failed`; `budget_exhausted` or
  `step_ceiling` projects `partial` ("needs continuation") and does not complete
  the Work Item. Code Mode work counts as verified only with a successful
  `completionEvidence` receipt.
- **Output schema (opt-in).** `buildDelegationWorkOrder({ outputSchema })` asks
  for a fenced JSON block; a structural validator records its verdict in
  `metadata.outputContract` and never changes the child's answer.

## Approved Writes

`propose_tool_write` stores one exact write call on a deterministic approval
row (`kind: home_tool_write`), parks the run `requires_approval`, and executes
the stored call exactly once on approve (approval latch plus conditional run
claim). `tediApprovals.resolve` and `respond_home_approval` share that path.

Write risk is fail-closed (`classifyWriteRisk`). A declared tool class decides
before the name does. Without one, a human-reserved action, a destructive hint, a
destructive verb or a missing risk tier makes the call high risk; only a declared
`bounded_write` with a stated blast radius is low. Operations the platform
classifies as reversible inside the organization are medium at most. High-risk
calls cannot use a wildcard approval. Tenant
`mcpConfig.toolParamDefaults` override model-invented args.

MCP calls on the kernel's behalf carry `X-Tedix-Kernel: true`, honored only from
authenticated service-binding callers and recorded as `actorType: "kernel"`.

## Operator Cancel

`cancel_home_run` is honored before dispatch (re-read status), before
materializing (write a cancel marker, skip the terminal patch), in flight (a
run-keyed `AbortController`; an operator abort never trips a breaker or
fallback), and at child reconcile (stop live children of a canceled parent).
The Agent runtime records a cancellation tombstone before terminating its
Workflow, so a cancel that beats Workflow creation still wins.

## Wake-Back and Recovery

Terminal child notifications go to `kernel_wake_queue` with a short debounce
(`KERNEL_INBOX_WAKE_DELAY_MS`). Wakes arrive via the queue, alarms, cold-start
re-arm, and a reconciliation sweep. The first three are armed by a child event,
so a child that never started is caught only by on-read reconcile and the
sweep, which is why dispatch is awaited in-band, not left to `waitUntil`.

Backstops: a per-turn stall watchdog (`failStuckTurn`, status-guarded),
`reconcileRuns` while non-terminal Home runs exist, and
`reconcileStaleSubmissions` for interrupted reserve/finalize. Wake delivery is
deferred during an active turn.

**Non-guarantees.** The wake delay is a debounce target, not an SLA. Alarm paths
are fail-soft; a quiet org repairs on the next turn, cold activation, or
run-set read. Live streams are hints; run-set and history reads are the record.
Diagnose latency from `home-run-trace.v1.latency`, not a client spinner, and
measure time to first update separately from time to final answer (a
multi-tedi plan waits for every required branch).

## Memory and Context

The kernel assembles org-wide facts only (`memory_facts.tedi_id IS NULL`); each
tedi assembles its own. A delegated child skips compiled directives so the work
order stays the governing instruction. History is bounded by token pressure,
not turn count: past `COMPACTION_TRIGGER_RATIO` the oldest turns fold into one
checkpoint (`@tedix/context-core/compaction-boundary`), and a provider overflow
triggers one refold at half budget. The ledger is never modified.
