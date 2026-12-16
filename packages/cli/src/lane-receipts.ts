import { agentTraits } from "./agent-traits";
import { resolveAttemptPricing } from "@tedix/api-contract/schemas/runner-policy";
import { type LaneLimits } from "@tedix/api-contract/schemas/runner-routing";
import { WorkItemWaitCursorSchema as WorkWaitCursorSchema } from "@tedix/api-contract/schemas/work-wait";
import { AppendWorkAttemptStepsResultSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
import type {
	RuntimeAppArtifact,
	RuntimeAppProof,
} from "./lane-runtime-app-proof";
import type {
	LocalBranchArtifact,
	LocalBranchProof,
} from "./lane-local-branch-proof";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import {
	LaneResultSchema,
	verifyExistingLaneResult,
	verifyRepositoryLaneResult,
	type LaneResult,
	type LaneDeferral,
} from "./lane-result";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	WorkAttemptOutcomeSchema,
	type WorkAttemptSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import {
	NativeProviderActivitySchema,
	type NativeProviderActivity,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { runnerPlanUsage } from "./lane-budget";
import type { SubscriptionUsage } from "./lane-attempt-pricing";
import { localExecutors } from "./lane-routing";
import type { BudgetSnapshot } from "./scheduler-pacing";
import type { T3TurnReceipt } from "./t3";
import type { AgentSessionSnapshot } from "./agent-adapter";
import type { LaneAgentTurnResult } from "./lane-agent";
import { UUID_RE } from "./work-identity";
import { lastLaneOutputTurn } from "./lane-output";
import type { LaneLimitState } from "./lane-limits";
import type { RunMessage, RunStepQueue } from "./lane-steps";
import type { LaneObservation } from "./lane-telemetry";
import type { WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import { CliReadError } from "./hooks/hook-io";

export type WorkAttempt = z.infer<typeof WorkAttemptSchema>;
/** How many follow-up turns one Attempt takes on its thread. */
export const MAX_FOLLOW_UP_TURNS = 5;
/** How long a tedi-started run that asked a question waits for the answer before it settles. */
export const QUESTION_WAIT_MS = 60 * 60_000;
/** How often that wait reads new messages from the run's step channel. */
export const QUESTION_WAIT_POLL_MS = 5_000;
/**
 * True when a run that a tedi started ended its turn on a question for the
 * person: it posted a question step, or its answer ends on a "Question:" line
 * and carries no result line. Such a run stays live so the answer sent from
 * the conversation reaches the same run.
 */
export function turnAwaitsAnswer(input: {
	tediStarted: boolean;
	askedQuestionStep: boolean;
	finalMessage: string | undefined;
}): boolean {
	if (!input.tediStarted) return false;
	const message = input.finalMessage ?? "";
	if (message.includes("TEDIX_LANE_RESULT")) return false;
	if (input.askedQuestionStep) return true;
	const lastLine = message.trim().split("\n").at(-1) ?? "";
	return /^(?:[*_#>\s-]*)question\s*:/i.test(lastLine);
}
/** How many bounded turns a verify-only Attempt gets to fix a malformed declaration. */
/** How many bounded recovery rounds a completed turn waits for a failed turn-end follow-up read. */
export const MAX_TURN_END_READ_RETRIES = 4;
/**
 * How long a turn gets to end after it was asked to stop for an urgent
 * follow-up. Past it the runner says so in the run's log and goes on waiting:
 * it never escalates to a harder signal, which could cost the session.
 */
export const TURN_INTERRUPT_TIMEOUT_MS = 20_000;

/**
 * The signal that ends an agent's turn and leaves its session resumable, as
 * observed with the real command-line agents: both end the turn within about
 * a second and the next `resume` turn still has the whole conversation. An
 * agent without a confirmed clean stop gets none, and its follow-ups wait for
 * the turn to end.
 */
export function turnInterruptSignal(
	executor: string,
): NodeJS.Signals | undefined {
	return agentTraits(executor).interruptSignal;
}

/** Only explicit dates schedule another run. */
export function laneDeferralAt(result: LaneDeferral) {
	const declared = result.notBefore ?? result.until;
	const until = declared ? Date.parse(declared) : NaN;
	return Number.isFinite(until) ? until : undefined;
}

export interface SkillRevisionProof {
	evidenceId: string;
	evidenceUri: string;
	skillId: string;
	skillRevision: number;
	skillRunId: string;
}
/** A run left by a stopped runner cannot continue where it stopped. */
export class RestartResumeFallback extends Error {
	constructor(reason: string) {
		super(
			`Not continued after the runner restarted: ${reason}. This Attempt ends and the Work starts again with a clean retry`,
		);
	}
}
/**
 * A run left by a stopped runner whose agent session is gone but whose
 * checkout is still there. A new session needs a new identity and so a new
 * Attempt; that Attempt continues in the same checkout, with its commits.
 */
export class RestartSessionLost extends Error {
	constructor(reason: string) {
		super(
			`The agent session was lost when the runner restarted: ${reason}. This Attempt ends; the next one starts a new session in the same checkout and continues from its work`,
		);
	}
}

interface RunnerFailure {
	category:
		| "agent_gave_up"
		| "push_conflict"
		| "timeout"
		| "tedix_service_error"
		| "database_unavailable"
		| "validation_unavailable"
		| "verifier_protocol"
		| "acceptance_failed"
		| "model_context_too_small"
		| "credential_exchange"
		| "provider_auth"
		| "provider_route"
		| "provider_setup"
		| "provider_quota"
		| "provider_stall"
		| "stale_receipt"
		| "transport_interrupted"
		| "runner_error";
	step: string;
	source: "agent" | "tedix" | "runner";
	/** A plain sentence naming the cause, when the category alone is not enough. */
	detail?: string;
}

// Classify caught step errors, never the agent's free-form explanation.
export function runnerFailure(
	error: unknown,
	step: string,
	model?: string,
): RunnerFailure {
	const message = String(error);
	if (
		/compaction\.failed|context (?:length|window|size)|n_ctx|exceeds? the (?:available )?context|context overflow/i.test(
			message,
		)
	) {
		const sizes = message
			.match(/\b\d[\d,]{2,}\b/g)
			?.slice(0, 2)
			.join(" and ");
		return {
			category: "model_context_too_small",
			step,
			source: "runner",
			detail: `${model ? `The model ${model}` : "The local model"} has a context window smaller than the lane prompt${sizes ? ` (token counts in the error: ${sizes})` : ""}. Load it with a larger context or route to another model.`,
		};
	}
	if (
		/(?:credential|session).*exchange|exchange.*(?:credential|session)|EXTERNAL_AGENT_IDENTITY_REQUIRED/i.test(
			message,
		)
	)
		return { category: "credential_exchange", step, source: "tedix" };
	if (
		/D1_ERROR|database (?:temporarily )?(?:unavailable|is locked)|SQLITE_BUSY/i.test(
			message,
		)
	)
		return { category: "database_unavailable", step, source: "tedix" };
	if (/timed? ?out|timeout|ETIMEDOUT/i.test(message))
		return { category: "timeout", step, source: "runner" };
	if (error instanceof CliReadError)
		return { category: "tedix_service_error", step, source: "tedix" };
	return {
		category:
			step === "result_validation" ? "validation_unavailable" : "runner_error",
		step,
		source: "runner",
	};
}

const tediLaneTurnReceiptSchema = z.object({
	followUpTurns: z.number().int().min(0).max(MAX_FOLLOW_UP_TURNS),
	workspace: z.string().regex(/^lane-[0-9a-f]{24}$/),
	messageIds: z.array(z.string()).optional(),
});

export interface Receipt {
	itemId: string;
	/** The task's title, so the Tedix app can name what runs on this Mac. */
	title?: string;
	version: number;
	phase:
		| "preparing"
		| "deferred"
		| "admitted"
		| "running"
		| "settling"
		| "settled"
		| "failed";
	retentionSettledAt?: number;
	/** When the runner first recorded this Attempt's outcome for route health. */
	routeHealthAt?: number;
	machineReservation?: string;
	firstTurnPending?: boolean;
	pid?: number;
	processIdentity?: string;
	t3Turn?: T3TurnReceipt;
	tediTurn?: z.infer<typeof tediLaneTurnReceiptSchema>;
	/**
	 * The native turn in flight, or the one that just ended. A restart recovers
	 * an unfinished turn by its marker and replays a `terminal` one, so the
	 * record is only replaced by the next turn's marker or `pendingTurnEnd`,
	 * or dropped once the run takes no further turn.
	 */
	nativeAgentTurn?: NonNullable<AgentSessionSnapshot["pending"]> & {
		outputPath: string;
		terminal?: LaneAgentTurnResult;
	};
	session?: string;
	acpSessionId?: string;
	model?: string;
	routing?: Record<string, unknown>;
	interrupted?: boolean;
	/** The server rejected this Attempt. Never renew or replay its writes. */
	leaseRejected?: boolean;
	/** One attempt to restore this same native session and its Tedix registration. */
	sessionRecovery?: "pending" | "attempted";
	transportInterrupted?: boolean;
	approvalWait?: { id: string; expiresAt: string };
	nativeResumeCount?: number;
	/** The next step number of this run's log. */
	stepSeq?: number;
	attemptId?: string;
	executorKey?: string;
	outcome?: string;
	failure?: RunnerFailure;
	note?: string;
	telemetry?: LaneObservation;
	runnerSample?: WorkAttemptRunnerSample;
	estimatedCostUsd?: number;
	subscriptionShareUsd?: number;
	pricing?: ReturnType<typeof resolveAttemptPricing>;
	quotaBefore?: BudgetSnapshot;
	planUsageAtStart?: ReturnType<typeof runnerPlanUsage>;
	quotaStartedAt?: number;
	inheritedProviderSession?: boolean;
	subscriptionUsage?: SubscriptionUsage;
	limits?: LaneLimits;
	limitState?: LaneLimitState;
	/** Next reconciliation of an uncertain admission, settlement, or declared wait. */
	recheckAt?: number;
	settlementRetries?: number;
	settlementCheckFailures?: number;
	settlementWorkVersion?: number;
	settlementRevisionConflict?: boolean;
	admissionCheckFailures?: number;
	admissionRefusals?: number;
	admissionRetryAt?: number;
	preparationFailure?: { message: string; count: number; retryAt: number };
	sharedDeferral?: boolean;
	notBeforeDeferred?: boolean;
	admissionState?: "not_sent" | "unknown" | "rejected" | "admitted";
	repo?: string;
	/** Local source checkout whose Git registration and refs this run uses. */
	sourceRepo?: string;
	repoFree?: boolean;
	baseCommit?: string;
	commits?: string[];
	unpushedCommits?: string[];
	unpushedCommented?: string;
	/** Persist the push decision before running it so settlement retries only recheck proof. */
	missingResultPush?: "pending" | "attempted";
	missingResultPushRefusal?: string;
	waitingForLanding?: string;
	/** Why the last finished run left `unpushedCommits` off origin/main. */
	unpushedReason?: string;
	/** The earlier Attempt whose checkout `repo` names, while this try has none. */
	retainedAttemptId?: string;
	recoveredCommits?: Array<{
		commitSha: string;
		attemptId: string;
		session: string;
	}>;
	skillRevisionProof?: SkillRevisionProof;
	runtimeAppProof?: RuntimeAppProof;
	localBranchProof?: LocalBranchProof;
	pendingCommitProof?: string;
	laneResult?: LaneResult;
	pushConflictFollowUps?: number;
	resultCorrectionRequested?: boolean;
	unfinishedTurnFollowUp?: boolean;
	answerBeforeResultCorrection?: string;
	resultFormatError?: boolean;
	decisionResponseId?: string;
	waitResponseId?: string;
	waitRetryAt?: number;
	waitCursor?: z.infer<typeof WorkWaitCursorSchema>;
	waitReleasedAt?: number;
	existingProof?: Awaited<ReturnType<typeof verifyExistingLaneResult>>;
	repositoryProof?: Awaited<ReturnType<typeof verifyRepositoryLaneResult>>;
	/** The run changed nothing; `commits` are earlier ones verified on origin/main. */
	existingCommitsProven?: boolean;
	expectsCode?: boolean;
	skillRevisionArtifact?: { skillId: string; skillRevision: number };
	runtimeAppArtifact?: RuntimeAppArtifact;
	localBranchArtifact?: LocalBranchArtifact;
	held?: boolean;
	holdRecorded?: boolean;
	notBeforeRecorded?: boolean;
	pendingObservation?: Record<string, unknown>;
	reportRetryAt?: number;
	reportRetries?: number;
	completionPending?: boolean;
	completionRetries?: number;
	completionRetryAt?: number;
	completionError?: string;
	nativeActivity?: NativeProviderActivity;
	providerRecovery?: {
		reason: "provider_stall";
		observedAt: string;
		safeToRetry: true;
	};
	/**
	 * A completed turn whose turn-end follow-up read failed on the step channel.
	 * The original Attempt, its result and unread follow-ups stay preserved under
	 * the admitted Attempt fence until a fresh turn-end read succeeds or retries exhaust.
	 */
	pendingTurnEnd?: {
		phase: "initial" | "follow_up";
		exit: number;
		lastFile: string;
		turnStopped: boolean;
		followUpTurns: number;
		stop?: RunMessage;
		queuedSteps?: RunStepQueue;
		failedAt: string;
		retryAt: number;
		retries: number;
		lastError: string;
	};
}
interface InvalidLaneReceipt {
	file: string;
	workItemIds: string[];
	reason: string;
}

/**
 * The date a deferred run said its Work cannot continue before, while that
 * date is ahead and not yet recorded as the Work's start date.
 */
export function laneNotBefore(row: Receipt): string | undefined {
	if (
		row.notBeforeRecorded ||
		row.phase !== "deferred" ||
		row.laneResult?.outcome !== "deferred"
	)
		return;
	const { notBefore } = row.laneResult;
	return notBefore && Date.parse(notBefore) > Date.now()
		? notBefore
		: undefined;
}

const NOT_BEFORE_TIME_RE =
	/(?:Recheck at|Waits for its start date,) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/;

export function notBeforeRetryAt(detail: string, fallback: number): number {
	const match = NOT_BEFORE_TIME_RE.exec(detail);
	const parsed = match?.[1] ? Date.parse(match[1]) : Number.NaN;
	return Number.isFinite(parsed) && parsed > Date.now() ? parsed : fallback;
}

export function isSharedDeferral(detail: unknown): boolean {
	return (
		typeof detail === "string" &&
		/^(?:Deferred|Waiting\.|Waiting after two deferrals\.)/.test(detail)
	);
}

export function savedAdmissionReasons(note: string | undefined): unknown[] {
	const prefix = "Error: Admission not ready:";
	if (!note?.startsWith(prefix)) return [];
	try {
		const parsed: unknown = JSON.parse(note.slice(prefix.length));
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function isNotBeforeDeferral(
	receipt: Pick<Receipt, "notBeforeDeferred" | "note"> | undefined,
): boolean {
	if (receipt?.notBeforeDeferred) return true;
	const reasons = savedAdmissionReasons(receipt?.note);
	return (
		reasons.length > 0 &&
		reasons.every((reason) => isRecord(reason) && reason.code === "not_before")
	);
}

export function missingExecutorCapability(
	reasons: unknown[],
): string | undefined {
	for (const reason of reasons)
		if (
			isRecord(reason) &&
			reason.code === "capability_blocked" &&
			typeof reason.detail === "string" &&
			reason.detail.startsWith("Executor lacks capability ")
		)
			return reason.detail;
}

export function admissionRetryAt(refusals: number) {
	return (
		Date.now() +
		Math.min(60 * 60_000, 10 * 60_000 * 2 ** Math.min(refusals - 1, 3))
	);
}

export function hasLandedUnverifiedResult(row: Receipt) {
	return (
		row.phase === "settled" &&
		(row.outcome === "landed_unverified" ||
			(row.outcome === "succeeded" &&
				row.laneResult?.outcome === "landed_unverified")) &&
		!!row.commits?.length
	);
}

/**
 * Readiness gates that only an owner or admin can reopen. An elapsed task
 * deadline or a lapsed purpose window never clears by waiting, so a runner
 * that keeps asking spends a refused admission on every wake.
 */
const OWNER_RENEWAL_GATES: Record<string, string> = {
	task_contract:
		"Its task deadline or delegation terms no longer allow a run. An owner or admin can renew it with: tedix work edit <id> --task-deadline 7d",
	purpose:
		"Its purpose window has lapsed. An owner or admin can renew it with: tedix work edit <id> --renew-purpose",
};
const OWNER_RENEWAL_NOTE = "Owner renewal needed";

export function ownerRenewalNote(
	gates:
		| Array<{ gate: string; evaluation: string; detail: string }>
		| undefined,
): string | undefined {
	const gate = gates?.find(
		(row) => row.evaluation === "failed" && row.gate in OWNER_RENEWAL_GATES,
	);
	return gate && `${OWNER_RENEWAL_NOTE} (${gate.gate}): ${gate.detail}`;
}

/**
 * Why a receipt's Work revision stays parked until a person changes the
 * Work, in one plain line. Undefined while the run is in flight and for a
 * wait that ends on its own, such as a timed admission retry.
 */
export function laneHoldReason(row: Receipt): string | undefined {
	if (hasLandedUnverifiedResult(row)) return;
	if (!["settled", "deferred", "failed"].includes(row.phase)) return;
	if (
		(row.phase === "settled" || row.held) &&
		row.outcome === "succeeded" &&
		row.completionPending === false &&
		row.completionError
	)
		return row.completionError.startsWith("The result did not declare")
			? "The agent's run succeeded without declaring the task done, so the task was not completed."
			: "The agent finished, but Tedix refused to complete the task.";
	if (!row.held) return;
	if (row.note?.startsWith("Stopped by "))
		return "Someone stopped this run, so no agent starts this version of the task again.";
	if (row.note?.startsWith("Admission held:"))
		return "An earlier run already recorded a result for this version of the task, so no agent starts it again.";
	const renewal = row.note?.match(/^Owner renewal needed \((\w+)\)/)?.[1];
	if (renewal && OWNER_RENEWAL_GATES[renewal])
		return OWNER_RENEWAL_GATES[renewal].replace("<id>", row.itemId.slice(0, 8));
}

export function readReceipt(path: string): Receipt {
	const row = JSON.parse(readFileSync(path, "utf8"));
	if (isRecord(row)) {
		// Older runners held an unproven landing even after settlement failed.
		if (
			row.held &&
			typeof row.note === "string" &&
			/^Admission held: Attempt \S+ already recorded a (failed|rejected) result for Work revision \d+\./.test(
				row.note,
			)
		) {
			delete row.held;
			delete row.note;
		}
		// Old client budgets must not prevent the server from evaluating admission.
		if (
			(row.identicalFailures !== undefined ||
				(typeof row.note === "string" &&
					row.note.startsWith("Automatic execution held"))) &&
			row.held &&
			!(
				typeof row.note === "string" &&
				/^(Stopped by |Admission held:)/.test(row.note)
			)
		)
			row.held = false;
		if (
			row.retryAt !== undefined &&
			row.recheckAt === undefined &&
			(row.phase === "settling" ||
				row.admissionState === "unknown" ||
				(isRecord(row.laneResult) && row.laneResult.outcome === "deferred"))
		)
			row.recheckAt = row.retryAt;
		for (const key of [
			"retries",
			"retryAt",
			"retryDeadlineAt",
			"admissionFailure",
			"admissionFailureSignature",
			"runFailureSignature",
			"runFailureCounted",
			"runRetryAt",
			"identicalFailures",
			"retryable",
			"failureCommented",
		])
			delete row[key];
	}
	return row as Receipt;
}

export function readLaneReceipts(
	directory: string,
	cache = new Map<string, { stamp: string; row: Receipt }>(),
) {
	const receipts: Receipt[] = [];
	const invalid: InvalidLaneReceipt[] = [];
	for (const file of readdirSync(directory)) {
		if (!file.endsWith(".json") || file === "health-source.json") continue;
		const named = /^([0-9a-f-]{36})-(\d+)\.json$/.exec(file);
		let receiptItemId: unknown;
		try {
			const path = join(directory, file);
			const stat = statSync(path);
			const stamp = `${stat.mtimeMs}:${stat.size}`;
			const cached = cache.get(file);
			if (cached?.stamp === stamp) {
				receipts.push(cached.row);
				continue;
			}
			const row: unknown = readReceipt(path);
			receiptItemId = isRecord(row) ? row.itemId : undefined;
			if (
				isRecord(row) &&
				!named &&
				row.itemId === undefined &&
				![
					"phase",
					"pid",
					"session",
					"executorKey",
					"attemptId",
					"processIdentity",
					"repo",
					"admissionState",
					"outcome",
				].some((key) => key in row)
			)
				continue;
			if (
				!isRecord(row) ||
				typeof row.itemId !== "string" ||
				!UUID_RE.test(row.itemId) ||
				!Number.isSafeInteger(row.version) ||
				Number(row.version) < 1 ||
				(named &&
					(named[1] !== row.itemId || Number(named[2]) !== row.version)) ||
				typeof row.phase !== "string" ||
				![
					"preparing",
					"deferred",
					"admitted",
					"running",
					"settling",
					"settled",
					"failed",
				].includes(row.phase) ||
				(row.tediTurn !== undefined &&
					!tediLaneTurnReceiptSchema.safeParse(row.tediTurn).success) ||
				(row.pid !== undefined &&
					(!Number.isSafeInteger(row.pid) || Number(row.pid) <= 0)) ||
				(row.nativeResumeCount !== undefined &&
					(!Number.isSafeInteger(row.nativeResumeCount) ||
						Number(row.nativeResumeCount) < 0)) ||
				(row.sessionRecovery !== undefined &&
					row.sessionRecovery !== "pending" &&
					row.sessionRecovery !== "attempted") ||
				(row.leaseRejected !== undefined &&
					typeof row.leaseRejected !== "boolean") ||
				(row.transportInterrupted !== undefined &&
					typeof row.transportInterrupted !== "boolean") ||
				[
					"session",
					"executorKey",
					"attemptId",
					"retainedAttemptId",
					"processIdentity",
					"repo",
				].some(
					(key) =>
						row[key] !== undefined &&
						(typeof row[key] !== "string" || !row[key]),
				) ||
				(row.admissionState !== undefined &&
					(typeof row.admissionState !== "string" ||
						!["not_sent", "unknown", "rejected", "admitted"].includes(
							row.admissionState,
						))) ||
				(row.outcome !== undefined &&
					!WorkAttemptOutcomeSchema.safeParse(row.outcome).success) ||
				(row.approvalWait !== undefined &&
					!AppendWorkAttemptStepsResultSchema.shape.approvalWait.safeParse(
						row.approvalWait,
					).success) ||
				(row.laneResult !== undefined &&
					(!LaneResultSchema.safeParse(row.laneResult).success ||
						!isRecord(row.laneResult) ||
						row.laneResult.workItemId !== row.itemId ||
						row.laneResult.workVersion !== row.version)) ||
				(row.waitResponseId !== undefined &&
					(typeof row.waitResponseId !== "string" ||
						!UUID_RE.test(row.waitResponseId))) ||
				(row.nativeActivity !== undefined &&
					!NativeProviderActivitySchema.safeParse(row.nativeActivity)
						.success) ||
				(row.providerRecovery !== undefined &&
					(!isRecord(row.providerRecovery) ||
						row.providerRecovery.reason !== "provider_stall" ||
						row.providerRecovery.safeToRetry !== true ||
						typeof row.providerRecovery.observedAt !== "string" ||
						!Number.isFinite(Date.parse(row.providerRecovery.observedAt))))
			)
				throw new Error("Invalid receipt ownership fields");
			const receipt = row as unknown as Receipt;
			cache.set(file, { stamp, row: receipt });
			receipts.push(receipt);
		} catch {
			cache.delete(file);
			const workItemIds = [named?.[1], receiptItemId].filter(
				(id): id is string => typeof id === "string" && UUID_RE.test(id),
			);
			invalid.push({
				file,
				workItemIds,
				reason: `Dispatcher receipt ${file} is unreadable or has invalid ownership fields. Restore the original receipt before recovering its run.`,
			});
		}
	}
	return { receipts, invalid };
}
export function hasSettledOutcome(receipt: Receipt): boolean {
	return (
		receipt.phase === "settled" &&
		receipt.admissionState !== "unknown" &&
		WorkAttemptOutcomeSchema.safeParse(receipt.outcome).success
	);
}
export function retainsInterruptedWork(receipt: Receipt): boolean {
	return (
		receipt.phase === "deferred" &&
		!!receipt.session &&
		!!receipt.repo &&
		(receipt.attemptId
			? receipt.admissionState === "admitted" &&
				(receipt.outcome === "expired" ||
					(receipt.outcome === "cancelled" && !!receipt.approvalWait) ||
					(receipt.outcome === "failed" &&
						(receipt.transportInterrupted === true ||
							// A run that ended incomplete (its push refused) keeps its
							// checkout and session for the retry.
							receipt.laneResult?.outcome === "incomplete")))
			: !!receipt.retainedAttemptId && receipt.admissionState !== "unknown")
	);
}
/** How long a failed run's checkout waits for the retry that reuses it. */
const RETRY_CHECKOUT_MS = 24 * 60 * 60_000;

export function hasRetryCheckout(receipt: Receipt): boolean {
	return (
		!receipt.repoFree &&
		(retryableCheckoutOutcome(receipt.outcome) || !!receipt.retainedAttemptId)
	);
}

export function awaitsRetry(receipt: Receipt): boolean {
	return (
		hasRetryCheckout(receipt) &&
		receipt.retentionSettledAt !== undefined &&
		Date.now() - receipt.retentionSettledAt < RETRY_CHECKOUT_MS
	);
}
/** A resumed run needs time to renew its lease before the lease runs out. */
const RESTART_RESUME_MIN_LEASE_MS = 30_000;
/**
 * How long after it starts a runner renews the leases of runs a previous
 * runner left, until it takes each one up. A run it has not taken up by then
 * is left to the orphan sweep, so a run no runner can continue still expires.
 */
export const LEASE_BRIDGE_WINDOW_MS = 20 * 60_000;

const SETTLEMENT_OUTCOMES = new Set<string>([
	"waiting_on_user",
	"succeeded",
	"landed_unverified",
	"failed",
	"rejected",
	"cancelled",
	"expired",
]);

export function isSettlementOutcome(
	outcome: string | undefined,
): outcome is string {
	return typeof outcome === "string" && SETTLEMENT_OUTCOMES.has(outcome);
}

export function boundedTelemetryTools(
	tools: Record<string, number> | undefined,
): Record<string, number> {
	if (!tools) return {};
	return Object.fromEntries(
		Object.entries(tools)
			.filter(
				([name, count]) =>
					name.length > 0 && Number.isFinite(count) && count >= 0,
			)
			.map(([name, count]) => [name.slice(0, 200), Math.trunc(count)] as const)
			.sort(([a, ca], [b, cb]) => cb - ca || a.localeCompare(b))
			.slice(0, 200),
	);
}

export function receiptCostMicros(receipt: Receipt): number | undefined {
	if (receipt.pricing?.basis === "subscription_share")
		return receipt.subscriptionShareUsd === undefined
			? undefined
			: Math.round(receipt.subscriptionShareUsd * 1_000_000);
	if (
		typeof receipt.estimatedCostUsd === "number" &&
		Number.isFinite(receipt.estimatedCostUsd) &&
		receipt.estimatedCostUsd >= 0
	)
		return Math.round(receipt.estimatedCostUsd * 1_000_000);
	const rate = receipt.limits?.usdPerMillionTokens;
	const tokens = receipt.limitState?.tokens;
	if (
		typeof rate === "number" &&
		Number.isFinite(rate) &&
		rate > 0 &&
		typeof tokens === "number" &&
		Number.isFinite(tokens) &&
		tokens > 0
	)
		return Math.round((tokens / 1_000_000) * rate * 1_000_000);
	return undefined;
}

const UNDECLARED_INCOMPLETE_PATTERN =
	/\b(?:unfinished|incomplete|not\s+(?:yet\s+)?(?:done|finished|complete|completed|pushed|verified|landed)|still\s+(?:unmet|unfinished|incomplete|open|remaining|pending|needs?|to\s+do|in\s+progress)|remains?\s+(?:open|unmet|unfinished|incomplete|unverified|pending)|remaining\b|left\s+to\s+do|to\s+be\s+done|in\s+progress|partial(?:ly)?\b|uncommitted|unpushed|unverified|needs?\s+verification|follow-?up\s+(?:needed|required|remains?)|still\s+left|could\s+not\s+(?:finish|complete|push|verify)|couldn't\s+(?:finish|complete|push|verify)|unable\s+to\s+(?:finish|complete|push|verify)|blocked\s+(?:on|by)|timed?\s+out|ran\s+out\s+of)\b/i;

const UNDECLARED_DONE_PATTERN =
	/\b(?:all\s+(?:done|complete|completed|finished|checks?\s+(?:pass(?:ed|ing)?|green)|tests?\s+(?:pass(?:ed|ing)?|green))|scope\s+(?:is\s+)?(?:done|complete|completed|finished)|work\s+(?:is\s+)?(?:done|complete|completed|finished)|checks?\s+(?:are\s+)?(?:green|pass(?:ed|ing)?)|tests?\s+(?:are\s+)?(?:green|pass(?:ed|ing)?)|(?:pushed|landed)\s+(?:the\s+)?(?:fix|change|changes)|fix\s+is\s+(?:already\s+)?(?:on\s+origin\/main|landed|pushed|in\s+place)|already\s+on\s+origin\/main|accepted\s+outcome\s+(?:is\s+)?(?:met|satisfied|done|complete|completed|verified))\b/i;

export function undeclaredResultClaimsScopeDone(
	lastNote: string | undefined,
	commentBody?: string,
): boolean {
	const raw = lastNote?.trim() ?? "";
	const candidate =
		raw && raw !== "No final message" ? raw : (commentBody?.trim() ?? "");
	if (!candidate) return false;
	let declaredOutcome: string | undefined;
	const proseLines: string[] = [];
	for (const line of candidate.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("TEDIX_LANE_RESULT")) {
			const rest = trimmed.slice("TEDIX_LANE_RESULT".length).trim();
			if (rest.startsWith("{")) {
				try {
					const parsed = JSON.parse(rest);
					if (isRecord(parsed) && typeof parsed.outcome === "string")
						declaredOutcome = parsed.outcome;
				} catch {
					// Ignore malformed JSON and evaluate surrounding prose.
				}
			}
			continue;
		}
		proseLines.push(line);
	}
	const prose = proseLines.join("\n").trim();
	if (UNDECLARED_INCOMPLETE_PATTERN.test(prose)) return false;
	if (declaredOutcome !== undefined) return declaredOutcome === "completed";
	return UNDECLARED_DONE_PATTERN.test(prose);
}

export type OpenCodeTerminalEvidence =
	| { kind: "none" }
	| { kind: "incomplete"; sawStepStart: boolean }
	| { kind: "terminal_result"; finalMessage: string }
	| { kind: "terminal_error"; message: string; staleReceipt?: true };

/**
 * Reads the last detached OpenCode turn log for an Attempt so restart recovery
 * can tell whether the process stopped before a terminal result (for example,
 * right after `step_start`) or already emitted a terminal result or error.
 */
export function readOpenCodeTerminalEvidence(
	receipt: Receipt,
): OpenCodeTerminalEvidence {
	if (
		!receipt.session?.startsWith("opencode:") ||
		!receipt.repo ||
		!receipt.attemptId ||
		!UUID_RE.test(receipt.attemptId)
	)
		return { kind: "none" };
	const expectedSessionId = receipt.session.slice("opencode:".length);
	const directory = join(dirname(receipt.repo), receipt.attemptId);
	const turn = lastLaneOutputTurn(directory);
	if (turn === undefined) return { kind: "none" };
	const stdoutPath = join(directory, `stdout-${turn}.log`);
	if (!existsSync(stdoutPath)) return { kind: "none" };
	let raw: string;
	try {
		const size = statSync(stdoutPath).size;
		// Cap read at 4 MB from the tail so a huge log cannot stall a tick.
		const maxBytes = 4 * 1024 * 1024;
		if (size <= maxBytes) {
			raw = readFileSync(stdoutPath, "utf8");
		} else {
			const buffer = Buffer.alloc(maxBytes);
			const fd = openSync(stdoutPath, "r");
			try {
				readSync(fd, buffer, 0, buffer.length, size - buffer.length);
				raw = buffer.toString("utf8");
				const firstNewline = raw.indexOf("\n");
				if (firstNewline >= 0) raw = raw.slice(firstNewline + 1);
			} finally {
				closeSync(fd);
			}
		}
	} catch {
		return { kind: "none" };
	}
	let sawAnyEvent = false;
	let sawStepStart = false;
	let turnComplete = false;
	let identityMismatch = false;
	let streamError: string | undefined;
	let lastTextMessage: string | undefined;
	let finalMessage = "";
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (typeof event.type !== "string") continue;
		sawAnyEvent = true;
		if (typeof event.sessionID === "string") {
			if (event.sessionID !== expectedSessionId) {
				identityMismatch = true;
				break;
			}
		}
		const part = isRecord(event.part) ? event.part : undefined;
		if (event.type === "error") {
			streamError = JSON.stringify(event.error ?? event).slice(-24000);
		} else if (event.type === "step_start") {
			sawStepStart = true;
			turnComplete = false;
		} else if (event.type === "text" && !streamError) {
			const messageId =
				typeof part?.messageID === "string" ? part.messageID : undefined;
			if (lastTextMessage !== messageId) finalMessage = "";
			lastTextMessage = messageId;
			finalMessage = (
				finalMessage + (typeof part?.text === "string" ? part.text : "")
			).slice(-24000);
		} else if (event.type === "step_finish") {
			const reason = typeof part?.reason === "string" ? part.reason : undefined;
			turnComplete = reason !== "tool-calls";
		}
	}
	if (identityMismatch)
		return {
			kind: "terminal_error",
			message: "OpenCode session identity differs from the admitted session",
			staleReceipt: true,
		};
	if (streamError) return { kind: "terminal_error", message: streamError };
	if (turnComplete && finalMessage.trim())
		return { kind: "terminal_result", finalMessage };
	if (sawStepStart || sawAnyEvent) return { kind: "incomplete", sawStepStart };
	return { kind: "none" };
}

/**
 * A run whose runner stopped mid-turn, with its Attempt still live and owned by
 * its native session: the next runner continues that session in place instead
 * of letting the lease run out and starting the Work again.
 */
export function resumableAfterRestart(
	row: Receipt,
	attempt: WorkAttempt,
): boolean {
	return (
		resumableReceipt(row) &&
		attempt.id === row.attemptId &&
		attempt.externalSessionKey === row.session &&
		!attemptEnded(attempt) &&
		!!attempt.expiresAt &&
		Date.parse(attempt.expiresAt) > Date.now() + RESTART_RESUME_MIN_LEASE_MS
	);
}
export function attemptEnded(
	attempt: Pick<
		WorkAttempt,
		"outcome" | "finishedAt" | "runtimeState" | "expiresAt"
	>,
): boolean {
	return (
		!!attempt.outcome ||
		!!attempt.finishedAt ||
		["finished", "failed", "expired", "cancelled"].includes(
			attempt.runtimeState,
		) ||
		(!!attempt.expiresAt && Date.parse(attempt.expiresAt) <= Date.now())
	);
}

export function receiptSessionExecutor(
	session: string | undefined,
): string | undefined {
	return session?.split(":", 1)[0];
}

/** A saved result still needs a lease for proof and settlement, never another turn. */
export function needsLeaseAfterRestart(row: Receipt): boolean {
	const executor = receiptSessionExecutor(row.session);
	return (
		(row.phase === "admitted" ||
			row.phase === "running" ||
			row.phase === "settling") &&
		row.admissionState === "admitted" &&
		!row.leaseRejected &&
		row.outcome !== "expired" &&
		!!row.repo &&
		!!row.executorKey &&
		(localExecutors as readonly string[]).includes(executor ?? "") &&
		!row.interrupted &&
		!row.approvalWait &&
		!row.pendingTurnEnd &&
		!row.completionPending &&
		!!row.attemptId
	);
}
function resumableReceipt(row: Receipt): boolean {
	return (
		needsLeaseAfterRestart(row) &&
		row.pendingCommitProof === undefined &&
		(row.phase !== "settling" || !isSettlementOutcome(row.outcome))
	);
}
/** Old unanswered receipts must not silently restart when their creation path is retired. */
export function hasRetiredQuestion(receipt: Receipt): boolean {
	return "runQuestion" in receipt && Boolean(receipt.runQuestion);
}

export function nativePreparationTimedOut(receipt: Receipt): boolean {
	return (
		!receipt.session &&
		!receipt.attemptId &&
		receipt.admissionState !== "unknown" &&
		receipt.admissionState !== "rejected" &&
		receipt.note === "TimeoutError: The operation timed out."
	);
}
export function orphanStopNote(receipt: Receipt): string {
	let tail = "";
	if (receipt.repo && receipt.attemptId && UUID_RE.test(receipt.attemptId)) {
		const directory = join(dirname(receipt.repo), receipt.attemptId);
		// The turn that was running is the last one that wrote there.
		const path = join(
			directory,
			`stderr-${lastLaneOutputTurn(directory) ?? 0}.log`,
		);
		if (existsSync(path)) {
			const size = statSync(path).size;
			const buffer = Buffer.alloc(Math.min(size, 1200));
			const fd = openSync(path, "r");
			try {
				readSync(
					fd,
					buffer,
					0,
					buffer.length,
					Math.max(0, size - buffer.length),
				);
				tail = buffer.toString().trim();
			} finally {
				closeSync(fd);
			}
		}
	}
	return `Orphan lane stopped after its Attempt expired (exit code 143, SIGTERM). stderr tail: ${tail || "(empty)"}`;
}

export function retryableCheckoutOutcome(
	outcome: string | null | undefined,
): boolean {
	return (
		outcome === "failed" || outcome === "expired" || outcome === "rejected"
	);
}
