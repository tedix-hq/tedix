import { estimateInferenceTokens } from "./inference-guardrails";
import type { FacetTurnUsage } from "./step-telemetry";

export interface PiProviderAttempt {
	readonly runId: string;
	readonly attemptId: string;
}

export interface PiPreparedProviderAttempt {
	readonly ordinal: number;
	readonly providerAttempt: Readonly<PiProviderAttempt>;
}

export interface PiStepReservation {
	runId: string;
	stepId: string;
	estimatedTokens: number;
}

export interface PiStepReceipt {
	runId: string;
	stepId: string;
	actualTokens: number | null;
}

export interface PiAccountingAttempt {
	id: string;
	estimatedTokens: number;
	phase: "prepared" | "started" | "completed" | "unknown";
	usage: FacetTurnUsage | null;
	acknowledged: boolean;
	effectsStarted: boolean;
	effectIds?: string[];
	effectTools?: Record<string, string>;
	effectsSealed?: boolean;
	/** An owned conversation answer survived a reset that interrupted this attempt. */
	interruptedReceiptSealed?: true;
	/** Provider-generated call identities retained before Pi enters its tool phase. */
	generatedToolCallIds?: string[];
}

export interface PiAccountingPolicy {
	/** Durable provider-call ceiling; absent means no step-count stop. */
	maxSteps?: number;
}

export interface PiInferenceEstimate {
	messages: readonly unknown[];
	estimatedTokens?: number;
}

export const RECEIPT_CONFLICT = "Conflicting inference receipt";

/** Accounting/policy errors must not trip the model provider circuit breaker. */
export class PiAccountingError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "PiAccountingError";
	}
}

export function validatePiReservation(
	ctx: PiInferenceEstimate,
	policy: PiAccountingPolicy,
): void {
	if (
		policy.maxSteps !== undefined &&
		(!Number.isSafeInteger(policy.maxSteps) || policy.maxSteps < 1)
	)
		throw new Error("Invalid durable inference policy");
	if (
		ctx.estimatedTokens !== undefined &&
		(!Number.isSafeInteger(ctx.estimatedTokens) || ctx.estimatedTokens < 1)
	)
		throw new Error("Invalid inference token estimate");
}

export function preparePiReservation(
	attempts: PiAccountingAttempt[],
	ctx: PiInferenceEstimate,
	policy: PiAccountingPolicy,
): { attempt: PiAccountingAttempt; ordinal: number } {
	const prepared = attempts.find((attempt) => attempt.phase === "prepared");
	const ordinal = attempts.filter(
		(attempt) => attempt.phase !== "prepared",
	).length;
	if (policy.maxSteps !== undefined && ordinal >= policy.maxSteps)
		throw new Error("Durable provider-call ceiling reached");
	const attempt: PiAccountingAttempt = prepared ?? {
		id: crypto.randomUUID(),
		estimatedTokens:
			ctx.estimatedTokens ?? estimateInferenceTokens(ctx.messages),
		phase: "prepared",
		usage: null,
		acknowledged: false,
		effectsStarted: false,
	};
	if (!prepared) attempts.push(attempt);
	return { attempt, ordinal };
}

/** Apply a receipt to its original attempt. Returns whether it needs saving. */
export function applyPiProviderReceipt(
	attempt: PiAccountingAttempt | undefined,
	usage: FacetTurnUsage,
	generatedToolCallIds: string[],
	original: PiProviderAttempt,
	boundRunId: string | null,
): boolean {
	if (!attempt || attempt.phase === "prepared")
		throw new Error("Step receipt has no started reserved inference attempt");
	if (generatedToolCallIds.some((id) => typeof id !== "string" || !id))
		throw new Error("Invalid provider tool call receipt");
	const calls = [...new Set(generatedToolCallIds)].sort();
	for (const value of Object.values(usage))
		if (value !== null && (!Number.isSafeInteger(value) || value < 0))
			throw new Error("Invalid provider usage receipt");

	if (attempt.phase === "completed") {
		const toolCallsChanged =
			JSON.stringify([...(attempt.generatedToolCallIds ?? [])].sort()) !==
			JSON.stringify(calls);
		if (toolCallsChanged) {
			console.error({
				event: "pi.inference_receipt_conflict",
				runId: original.runId,
				attemptId: original.attemptId,
				boundRunId,
				toolCallsChanged,
			});
			// The rejected response never reaches its tool phase; keep the first receipt.
			throw new PiAccountingError(RECEIPT_CONFLICT);
		}
		const storedUsage = attempt.usage;
		if (
			storedUsage?.inputTokens !== usage.inputTokens ||
			storedUsage?.outputTokens !== usage.outputTokens ||
			storedUsage?.totalTokens !== usage.totalTokens
		)
			console.warn({
				event: "pi.inference_receipt_usage_replayed",
				runId: original.runId,
				attemptId: original.attemptId,
			});
		return false;
	}

	if (attempt.phase === "unknown") attempt.acknowledged = false;
	delete attempt.interruptedReceiptSealed;
	attempt.generatedToolCallIds = calls;
	attempt.phase = "completed";
	attempt.usage = { ...usage };
	return true;
}
