/** Pure recovery decisions for stale kernel and tedi submissions. */

import type {
	SubmissionSettleOutcome,
	TediRecoveryDecision,
} from "@tedix/db/queries/runtime-submissions/settlement";
import {
	kernelRunStatusToSubmissionOutcome,
	runEventKindToSubmissionOutcome,
} from "./runtime-submission-bridge";

/**
 * Normalize a D1 timestamp (`"YYYY-MM-DD HH:MM:SS"`, UTC, no zone) — or an
 * already-ISO value — to epoch ms. Explicit UTC, so the result does not depend on
 * the host timezone. Returns NaN for null/unparseable input.
 */
export function parseDbTimestampMs(value: string | null | undefined): number {
	if (!value) return Number.NaN;
	const iso = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
	return Date.parse(iso);
}

/**
 * Decide recovery for a stale kernel submission left `running` by probing the
 * kernel run's own status and its liveness signal:
 *
 *  - run is already terminal (completed/failed/canceled) → return the settle
 *    outcome (missed fail-soft settle at turn completion);
 *  - run is in an active-execution state (`running` or `queued`) and the last
 *    liveness signal (latest kernel event `createdAt`, falling back to
 *    `submission.updatedAt`) is older than the crash lease → the DO was evicted
 *    mid-turn without a terminal status → return `"failed"`;
 *  - run is in an active-execution state but still within the crash lease →
 *    null (skip; the turn may still be executing — never kill a live/slow turn);
 *  - run is parked (`requires_approval`) → null always (legitimately awaiting
 *    user/operator action; must never be terminalized by the liveness sweep).
 *
 * Delegated waits may outlive the crash lease. A fresh observation from the
 * exact child extends liveness without treating historical running status as
 * proof of execution. The caller's settleKernelSubmission is exactly-once,
 * so a concurrent real terminal settle (turn completion / operator cancel) wins
 * any race.
 */
export function decideKernelSubmissionRecovery(args: {
	runStatus: string;
	/** Durable operator abort intent (submission.abortRequestedAt); null = none. */
	abortRequestedAt?: string | null;
	lastSignalMs: number;
	nowMs: number;
	crashLeaseMs: number;
	/** Freshly read evidence for this parent's exact tenant, tedi and child run. */
	childRun?: { status: unknown; latestEventAt: unknown } | null;
}): SubmissionSettleOutcome | null {
	// Already terminal — settle the stranded submission row, no run-row update needed.
	// Completed work wins over a recorded abort intent.
	const terminalOutcome = kernelRunStatusToSubmissionOutcome(args.runStatus);
	if (terminalOutcome !== null) return terminalOutcome;

	// Durable operator abort intent: honored on any non-terminal
	// status — deliberately before the parked guard (a requires_approval run with
	// an explicit stamp is recorded operator intent, not sweep guesswork) and
	// before the lease (a durable abort must not wait out the crash lease; the
	// sweep's staleness pre-filter is the built-in grace). Precedence:
	// completed-work-wins → abort → budget → timeout.
	if (args.abortRequestedAt != null) return "canceled";

	// Parked: legitimately awaiting user action — never terminalize.
	if (args.runStatus === "requires_approval") return null;

	// A delegated parent can be silent while its child durably waits on a
	// command. Only a recent observation extends liveness; a historical running
	// status (or a timestamp in the future) is not proof the child is still alive.
	const child = args.childRun;
	const childSignalMs = parseDbTimestampMs(
		typeof child?.latestEventAt === "string" ? child.latestEventAt : null,
	);
	if (
		child &&
		["queued", "running", "streaming", "requires_approval"].includes(
			String(child.status),
		) &&
		Number.isFinite(childSignalMs) &&
		childSignalMs <= args.nowMs &&
		childSignalMs >= args.nowMs - args.crashLeaseMs
	)
		return null;

	// Active-execution states (running / queued): apply crash-lease liveness check.
	if (
		(args.runStatus === "running" || args.runStatus === "queued") &&
		Number.isFinite(args.lastSignalMs) &&
		args.lastSignalMs < args.nowMs - args.crashLeaseMs
	) {
		return "failed";
	}

	// Within the lease, or unknown status → leave.
	return null;
}

/**
 * Turn-journal phase for a tedi submission.
 *
 * Advances monotonically server-side from the events the runtime already emits
 * (no new RPC) at the cognitive-runtime event choke point:
 *   admitted ≡ before_provider  → provider_started → tool_request_recorded → committed
 *
 * Recovery keys off this to distinguish a crash before any side effect
 * (`admitted` / null, safe to requeue) from a crash mid-execution
 * (`provider_started`+, tools may have fired, must not requeue).
 *
 * Cross-file DEP: the canonical const + `RuntimeSubmissionPhase` type must be
 * added to packages/db/src/schema/runtime-submissions.ts as
 * `RUNTIME_SUBMISSION_PHASE_VALUES` and the `phase` column added (see the ALTER
 * in the blueprint). This local union mirrors those values so the recovery
 * decision typechecks within this file's slice; collapse to the schema export
 * once that column lands.
 */
export const TEDI_SUBMISSION_PHASE_VALUES = [
	"admitted",
	"provider_started",
	"tool_request_recorded",
	"committed",
] as const;
export type TediSubmissionPhase = (typeof TEDI_SUBMISSION_PHASE_VALUES)[number];

/**
 * Decide phase-aware recovery for a stale `tedi_message` submission left
 * `running`. Replaces the coarse
 * terminal-or-fail binary with a journal-phase × crash-point decision bounded by
 * the durable retry budget.
 *
 * Decision table (in evaluation order):
 *  1. terminal run event exists (any phase) → settle with its outcome — the run
 *     truly finished (a missed fail-soft choke-point settle). Exactly-once via
 *     the reserve→finalize CAS. Completed work wins over a recorded abort.
 *  1b. durable operator abort intent recorded (`abortRequestedAt`) → `"canceled"`
 *     — before the lease (an abort must not wait out the crash lease) and it
 *     blocks requeue. Null on legacy rows keeps today's decisions exactly.
 *  2. still within the crash lease (recent activity) → null = leave; never kill a
 *     live/slow turn.
 *  3. `attemptCount >= maxRetry` (budget spent) → `"failed"` — hard recovery
 *     bound, even for an otherwise-requeue-safe phase. Prevents infinite recovery.
 *  4. crashed before input delivery — positive evidence required: phase is
 *     exactly `"admitted"` (the journal affirmatively says the row was admitted
 *     and never advanced) and `inputAppliedAt == null` — and the lease has
 *     expired → `"requeue"`: no provider/tool side effect can have fired, so
 *     re-dispatch is safe by construction.
 *  5. otherwise (lease expired, but not provably pre-provider) → `"failed"`: the
 *     turn may have run a provider/tool call; re-running could double-execute, so
 *     terminalize, never requeue.
 *
 * Legacy / null-phase safety (load-bearing): a fully-unjournaled row — `phase`
 * null (the column is absent, or the runtime never emitted a phase-advancing
 * event) — carries no proof of the pre-provider state, so it falls through to
 * step 5 = `"failed"`, behaving exactly as today's coarse terminal-or-fail path.
 * Requeue demands affirmative `phase === "admitted"` evidence; absence of data is
 * never read as "safe to requeue". This is why the requeue gate is `=== admitted`
 * (positive) and not `<= admitted` (which would mis-include null/legacy).
 *
 * No double-execution (load-bearing): requeue requires both the affirmative
 * `admitted` phase and `inputAppliedAt == null` — the EARLIEST "input accepted"
 * marker, stamped on the runtime's first `run.started`, which precedes any tool
 * call in emission order. A dropped later event can only make the outcome more
 * conservative (fail where requeue was safe) — never the reverse. The caller's
 * settle remains exactly-once, so a concurrent real terminal settle wins any race.
 */
export function decideTediSubmissionRecovery(args: {
	terminalEventKind: string | null;
	/** Journal phase from the submission row; null on legacy/unknown rows. */
	phase?: TediSubmissionPhase | null;
	/** ISO when the runtime first accepted the input (first run.started); null = never. */
	inputAppliedAt?: string | null;
	/** Durable operator abort intent (submission.abortRequestedAt); null = none. */
	abortRequestedAt?: string | null;
	/** Durable per-logical-turn requeue count (submission.attemptCount). */
	attemptCount?: number;
	/** Durable requeue bound (submission.maxRetry, schema default 10). */
	maxRetry?: number;
	lastSignalMs: number;
	nowMs: number;
	crashLeaseMs: number;
}): TediRecoveryDecision {
	// 1. The run truly finished — settle with the recorded terminal outcome.
	// Completed work wins over a recorded abort intent.
	if (args.terminalEventKind) {
		return runEventKindToSubmissionOutcome(args.terminalEventKind);
	}

	// 1b. Durable operator abort intent — honored before the lease
	// (a durable abort must not wait out the 30-min crash lease; the sweep's
	// staleness pre-filter plus exactly-once settle is the built-in grace) and it
	// blocks requeue below. Null on legacy rows → exactly today's decisions.
	// Precedence: completed-work-wins → abort → budget → timeout.
	if (args.abortRequestedAt != null) return "canceled";

	// 2. Within the lease (or no usable liveness signal) → never kill a live turn.
	const leaseExpired =
		Number.isFinite(args.lastSignalMs) &&
		args.lastSignalMs < args.nowMs - args.crashLeaseMs;
	if (!leaseExpired) return null;

	// 3. Durable retry budget spent → hard fail, even for a requeue-safe phase.
	// `maxRetry` defaults to the schema default (10) when the column is absent on
	// a legacy row; attemptCount defaults to 0. Bounded recovery: a DO restart
	// cannot reset this because attemptCount lives in D1.
	const attemptCount = args.attemptCount ?? 0;
	const maxRetry = args.maxRetry ?? 10;
	if (attemptCount >= maxRetry) return "failed";

	// 4. Crashed before any side effect — positive evidence only. The phase must
	// affirmatively read `admitted` (journal proves admitted-but-never-advanced)
	// and the input was never applied. A null phase (legacy / unjournaled row)
	// proves nothing → it must not requeue; it falls through to step 5.
	const neverAppliedInput = !args.inputAppliedAt;
	const provablyPreProvider = args.phase === "admitted";
	if (neverAppliedInput && provablyPreProvider) return "requeue";

	// 5. Crashed mid-execution, or an unjournaled/legacy row that cannot prove the
	// pre-provider state → fail, never requeue, to avoid double-execution. This is
	// exactly today's coarse path for the null-phase case.
	return "failed";
}

/**
 * Recovery decision for a stale kernel routing run left `running`/`queued` past
 * the crash lease (a deploy evicted the org KernelDO mid-turn; the inline turn is
 * wrap-or-lose — see kernel-do.ts runPlannerStep). The kernel router is a pure
 * route→{delegate | write-propose | direct-read} decision; its committed external
 * side effects are (a) dispatching a child tedi run (delegatedTediId/childRunId
 * become non-null on the run row) and (b) running a write/direct-read tools/call
 * (the route decision itself — metadata.kernelRoute flips from null to the chosen
 * route). So a turn that crashed with no route decided and no delegation dispatched
 * did nothing externally and is safe to re-drive verbatim.
 *
 * Decision table (evaluation order):
 *  1. terminal status → null (caller settles the stranded submission).
 *  2. requires_approval → null (parked; never terminalize or re-drive).
 *  3. not running/queued → null.
 *  4. within the crash lease → null (never kill a live/slow turn).
 *  5. attemptCount >= maxRetry → "failed" (durable budget spent; a turn that
 *     crashes on every deploy still terminalizes after N attempts).
 *  6. Positive pre-side-effect proof — `kernelRoute === null` (the affirmative
 *     persist-first stamp, only flipped when the route decision completes) and
 *     both delegation columns null → "redrive": re-running the route decision has
 *     no external effect (LLM re-plan = cost only).
 *  7. otherwise (route decided / delegation dispatched / no affirmative proof) →
 *     "failed": re-running could double-dispatch a child or re-fire a write call.
 *
 * Affirmative-only (load-bearing, mirrors the tedi requeue gate): `kernelRoute`
 * must read exactly `null` — a metadata that lacks the key (`undefined`, a legacy
 * row) proves nothing and falls through to "failed". Absence of data is never read
 * as "safe to re-drive". The delegation columns are explicit run-row columns whose
 * natural unset value is null, so `== null` there is itself affirmative. The
 * caller's settle is exactly-once, so a concurrent real terminal settle wins any
 * race with a re-drive, and the child-dispatch path is independently idempotent on
 * a deterministic clientRequestId.
 */
export type KernelRecoveryDecision = "redrive" | "failed" | null;

/**
 * Crash lease for one stale kernel run. A run that never decided a route and
 * never dispatched a child did nothing external, and a live DO turn past the
 * stall watchdog (240s) is already failed by it — so such a run that has been
 * silent for {@link KERNEL_UNROUTED_CRASH_LEASE_MS} was lost (usually to a
 * deploy) and is re-driven then, not after the full lease.
 */
export const KERNEL_UNROUTED_CRASH_LEASE_MS = 6 * 60_000;

export function kernelCrashLeaseMs(args: {
	kernelRoute?: unknown;
	delegatedTediId?: string | null;
	childRunId?: string | null;
	defaultLeaseMs: number;
}): number {
	return args.kernelRoute === null &&
		args.delegatedTediId == null &&
		args.childRunId == null
		? Math.min(KERNEL_UNROUTED_CRASH_LEASE_MS, args.defaultLeaseMs)
		: args.defaultLeaseMs;
}

export function decideKernelRedrive(args: {
	runStatus: string;
	/**
	 * `metadata.kernelRoute` from the run row. Exactly `null` is the affirmative
	 * persist-first "route not yet decided" stamp; `undefined`/absent proves
	 * nothing (legacy row) and is treated conservatively.
	 */
	kernelRoute?: string | null;
	/** Run-row column; non-null once a child tedi run was dispatched. */
	delegatedTediId?: string | null;
	/** Run-row column; non-null once a child run id was minted. */
	childRunId?: string | null;
	/** Durable operator abort intent (submission.abortRequestedAt); null = none. */
	abortRequestedAt?: string | null;
	/** Durable per-logical-turn re-drive count (submission.attemptCount). */
	attemptCount?: number;
	/** Durable re-drive bound (submission.maxRetry, schema default 10). */
	maxRetry?: number;
	lastSignalMs: number;
	nowMs: number;
	crashLeaseMs: number;
}): KernelRecoveryDecision {
	// 1. Already terminal → caller settles the stranded submission, no run patch.
	if (kernelRunStatusToSubmissionOutcome(args.runStatus) !== null) return null;
	// 2. Parked, awaiting user action → never terminalize or re-drive.
	if (args.runStatus === "requires_approval") return null;
	// 3. Only active-execution states are recoverable.
	if (args.runStatus !== "running" && args.runStatus !== "queued") return null;
	// 4. Within the lease (or no usable signal) → never kill a live/slow turn.
	const leaseExpired =
		Number.isFinite(args.lastSignalMs) &&
		args.lastSignalMs < args.nowMs - args.crashLeaseMs;
	if (!leaseExpired) return null;
	// 5. Durable re-drive budget spent → hard fail (attemptCount lives in D1, so a
	// DO restart cannot reset it).
	const attemptCount = args.attemptCount ?? 0;
	const maxRetry = args.maxRetry ?? 10;
	if (attemptCount >= maxRetry) return "failed";
	// 5b. Durable operator abort: never re-drive an aborted turn. "failed" here
	// only means do-not-redrive — the outer decider's "canceled" governs the
	// settle outcome and the run-row patch.
	if (args.abortRequestedAt != null) return "failed";
	// 6. Positive pre-side-effect proof: affirmatively un-routed and un-delegated.
	const provablyUnrouted = args.kernelRoute === null;
	const provablyUndelegated =
		args.delegatedTediId == null && args.childRunId == null;
	if (provablyUnrouted && provablyUndelegated) return "redrive";
	// 7. Lease expired but provably-past (or not-provably-pre) a side effect → fail.
	return "failed";
}

/**
 * Liveness floor for the tedi stale-submission sweep: the run is alive while
 * either its event stream emits or its submission row advances. Without the
 * max(), a just-requeued row (bumped `updatedAt`, latest event still the
 * pre-crash `run.started`) would look stale again on the very next pass and
 * burn the durable requeue budget at sweep cadence. NaN inputs are ignored;
 * both missing → NaN (the deciders treat an unusable signal as "leave it").
 */
export function submissionLivenessFloorMs(
	latestEventAt: string | null | undefined,
	submissionUpdatedAt: string | null | undefined,
): number {
	const eventMs = parseDbTimestampMs(latestEventAt);
	const updatedMs = parseDbTimestampMs(submissionUpdatedAt);
	if (Number.isNaN(eventMs)) return updatedMs;
	if (Number.isNaN(updatedMs)) return eventMs;
	return Math.max(eventMs, updatedMs);
}
