import type { resolveAttemptPricing } from "@tedix/api-contract/schemas/runner-policy";
import type { WorkItemWaitCursorSchema as WorkWaitCursorSchema } from "@tedix/api-contract/schemas/work-wait";
import type {
	RuntimeAppArtifact,
	RuntimeAppProof,
} from "./lane-runtime-app-proof";
import type {
	LocalBranchArtifact,
	LocalBranchProof,
} from "./lane-local-branch-proof";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type * as z from "zod";
import type { verifyExistingLaneResult } from "./lane-result-ci-recovery";
import type { verifyRepositoryLaneResult } from "./lane-result";
import type { LaneResult } from "./lane-result-schema";
import type {
	TediCommit,
	WorkAttemptSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import type { NativeProviderActivity } from "@tedix/api-contract/schemas/dispatcher-health";
import type { runnerPlanUsage } from "./lane-budget";
import type { SubscriptionUsage } from "./lane-attempt-pricing";
import type { BudgetSnapshot } from "./scheduler-budget";
import type { T3TurnReceipt } from "./t3";
import type { AgentSessionSnapshot } from "./agent-adapter";
import type { LaneAgentTurnResult } from "./lane-agent";
import type { LaneLimitState, RunLimits } from "./lane-limits";
import type { RunMessage, RunStepQueue } from "./lane-steps";
import type { LaneObservation } from "./lane-telemetry";
import type { WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import type {
	RunnerFailure,
	tediLaneTurnReceiptSchema,
} from "./lane-receipt-schema";

/** A review that sends the commit back is a finished run without a commit. */
export const sendsCommitBack = (
	receipt: Pick<Receipt, "reviewsTediCommit" | "laneResult">,
) =>
	!!receipt.reviewsTediCommit &&
	receipt.laneResult?.outcome === "review_verdict" &&
	receipt.laneResult.verdict === "fail";

export type WorkAttempt = z.infer<typeof WorkAttemptSchema>;

export interface SkillRevisionProof {
	evidenceId: string;
	evidenceUri: string;
	skillId: string;
	skillRevision: number;
	skillRunId: string;
}

/** A checkout an ended run left to a later turn of its own agent session. */
export interface LiveCheckout {
	repo: string;
	session: string;
	/** The recorded turn; the session is watched until no later one runs. */
	turn: { marker: string; runId: string };
	/** The separate checkout prepared for the retry, reused until it is admitted. */
	retryRepo?: string;
	/** Why no separate checkout may be used yet, and when that is checked again. */
	blocked?: { reason: string; retryAt: number };
	/** The blocker is already on the parent Work. */
	blockerPosted?: boolean;
}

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
		| "failed"
		/** Gave its machine slot to urgent Work; the Attempt, checkout and session wait to resume. */
		| "paused";
	/** The Work's priority when this run started; urgent Work can pause low and normal runs. */
	priority?: string;
	/** When the run started, so the most recent pausable run is paused first. */
	startedAt?: number;
	/** The agent can continue its session in this checkout after a pause. */
	pausable?: boolean;
	/** Why this run is paused, and for which urgent Work. */
	paused?: { at: number; reason: string; urgentItemId: string };
	retentionSettledAt?: number;
	/** When the runner first recorded this Attempt's outcome for route health. */
	routeHealthAt?: number;
	machineReservation?: string;
	sharedAccountSlot?: string;
	firstTurnPending?: boolean;
	pid?: number;
	processIdentity?: string;
	t3Turn?: T3TurnReceipt;
	/** Checkouts later turns still use. Nothing in their run folder is cleaned up. */
	liveCheckouts?: LiveCheckout[];
	/** The lapsed Attempt whose credential store a rejoined turn still uses. */
	agentStoreAttemptId?: string;
	usageTurns?: Array<{ marker: string; runId?: string }>;
	usageRecovery?: {
		tries: number;
		retryAt: number;
		done?: boolean;
		/** The server's permanent refusal; recovery stops. */
		refused?: string;
	};
	/** Attempts this receipt replaced whose token counts are still being read. */
	earlierUsage?: Array<
		Pick<
			Receipt,
			| "itemId"
			| "attemptId"
			| "session"
			| "repo"
			| "acpSessionId"
			| "routing"
			| "usageTurns"
			| "t3Turn"
			| "nativeAgentTurn"
			| "usageRecovery"
		>
	>;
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
	/** Session allocated for this Work by the runner, rather than resumed from another Attempt. */
	oneOffSession?: string;
	/** The Work board confirmed receipt of the result for this Attempt. */
	resultDeliveredFor?: string;
	/** A one-shot automatic archive request must never undo a later manual restore. */
	sessionArchiveRequested?: true;
	acpSessionId?: string;
	model?: string;
	routing?: Record<string, unknown>;
	interrupted?: boolean;
	/** The server rejected this Attempt. Never renew or replay its writes. */
	leaseRejected?: boolean;
	/** One attempt to restore this same native session and its Tedix registration. */
	sessionRecovery?: "pending" | "attempted";
	transportInterrupted?: boolean;
	/** Server or network faults that stopped a resume before its turn started. */
	resumeFault?: { count: number; retryAt: number };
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
	limits?: RunLimits;
	limitState?: LaneLimitState;
	/** Next reconciliation of an uncertain admission, settlement, or declared wait. */
	recheckAt?: number;
	settlementRetries?: number;
	settlementCheckFailures?: number;
	settlementWorkVersion?: number;
	refusedCloseoutVersion?: number;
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
	/** The push refused for a lapsed lane credential was requeued once with a renewed one. */
	credentialPushRetried?: boolean;
	/** The lapsed-credential blocker is already on the Work. */
	credentialBlockerPosted?: boolean;
	/** The Work was told why this paused run's settlement is held. */
	pausedHoldPosted?: boolean;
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
	/** Evidence of a CMS theme commit; the server checks it when the Attempt settles. */
	themeCommitProof?: { evidenceId: string; evidenceUri: string };
	localBranchProof?: LocalBranchProof;
	pendingCommitProof?: string;
	laneResult?: LaneResult;
	pushConflictFollowUps?: number;
	/** The brief told the tedi that the runner publishes its commit. */
	runnerPublishes?: boolean;
	/** Publisher continuation, retained independently of the tedi's turn. */
	assignedPublish?: {
		machine: string;
		risk: unknown;
		reviewFirst?: string;
		head?: string;
		retryAt?: number;
		problem?: string;
	};
	/** How often a commit the runner could not publish went back to the tedi. */
	publishFollowUps?: number;
	/** This run reviews a tedi's commit and publishes it or sends it back. */
	reviewsTediCommit?: boolean;
	/** What the runner did with the tedi's commits; the settlement reports it. */
	tediCommit?: TediCommit;
	/** The Work already says that the runner published this change. */
	publishNoted?: boolean;
	resultCorrectionRequested?: boolean;
	taskOutputCorrectionRequested?: boolean;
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
	 * A completed turn whose turn-end follow-up read failed on the step channel,
	 * or whose next turn waits for the machine-tools connection to restart.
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
		/** How often the next turn already waited for the connection. */
		connectionWaits?: number;
		lastError: string;
	};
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
