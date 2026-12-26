/** The minimal event shape both the stream and the evidence read carry. */
export type DelegationEvent = {
	id: string;
	kind: string;
	toolCallId?: string | null;
	payload?: Record<string, unknown> | null;
	createdAt: string;
};

export type DelegationStepStatus = "running" | "completed" | "failed";

export type DelegationStep = {
	id: string;
	/** What was done, as a short past-tense sentence ("Read a web page"). */
	label: string;
	/** The exact tool id, kept for a hover title. */
	detail: string | null;
	status: DelegationStepStatus;
	startedAt: string;
	durationMs: number | null;
	/** Consecutive calls of the same tool folded into this row. */
	attempts: number;
	/** How many of those attempts failed before the last one. */
	retries: number;
	/** Why the last attempt failed, in the runtime's words. */
	failureReason: string | null;
};

export type DelegationPhase =
	| "queued"
	| "working"
	| "waiting"
	| "stalled"
	| "completed"
	| "partial"
	| "failed"
	| "canceled";

export type DelegationLiveState = {
	phase: DelegationPhase;
	/** The current step in plain words, or null when nothing is known yet. */
	currentStep: string | null;
	elapsedMs: number | null;
	lastActivityAt: string | null;
	idleMs: number | null;
	steps: DelegationStep[];
	costUsd: number | null;
};
