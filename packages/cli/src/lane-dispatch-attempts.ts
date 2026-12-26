import { routingTierSchema } from "@tedix/api-contract/schemas/runner-routing";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkAttempt, Receipt } from "./lane-receipts";

function attemptLeaseElapsed(attempt: WorkAttempt) {
	return (
		attempt.outcome === "expired" ||
		(attempt.outcome === null &&
			!!attempt.expiresAt &&
			Date.parse(attempt.expiresAt) <= Date.now())
	);
}

export function attemptEnvironmentFailure(attempt: WorkAttempt) {
	return (
		attemptLeaseElapsed(attempt) ||
		((attempt.outcome === "failed" || attempt.outcome === "rejected") &&
			(attempt.metadata?.failureClass === "environment" ||
				attempt.metadata?.failureSource === "runner" ||
				attempt.metadata?.failureSource === "tedix"))
	);
}

export function failedRoute(attempt: WorkAttempt | undefined) {
	if (
		!attempt ||
		(!attemptLeaseElapsed(attempt) &&
			attempt.outcome !== "failed" &&
			attempt.outcome !== "rejected") ||
		!isRecord(attempt.metadata?.routing)
	)
		return undefined;
	const routing = attempt.metadata.routing;
	const tier = routingTierSchema.safeParse(routing.tier).data;
	if (!tier) return undefined;
	return {
		tier,
		provider:
			typeof routing.providerKey === "string"
				? routing.providerKey
				: typeof routing.modelProvider === "string"
					? routing.modelProvider
					: undefined,
		capacityRefused: routing.capacityRefused === true,
		environmentFailure: attemptEnvironmentFailure(attempt),
	};
}

function receiptNeedsFailover(receipt?: Receipt) {
	return (
		receipt?.outcome === "expired" ||
		(receipt?.outcome === "failed" &&
			(receipt.routing?.capacityRefused === true ||
				(receipt.failure !== undefined && receipt.failure.source !== "agent")))
	);
}

export function failedRoutingAttempt(previous?: Receipt) {
	return receiptNeedsFailover(previous) || previous?.outcome === "failed"
		? previous?.attemptId
		: undefined;
}

export function leaseMayBeLive(attempt: unknown): boolean {
	const expiry =
		isRecord(attempt) && typeof attempt.expiresAt === "string"
			? Date.parse(attempt.expiresAt)
			: NaN;
	return !Number.isFinite(expiry) || expiry > Date.now();
}

/**
 * A cancelled Attempt that carries no verdict on the Work: the agent declared
 * a wait, the runner cancelled it before the agent turn started (a runner
 * stop, or a Work revision landing during start), or its commit went to a
 * review, which holds the Work back itself until it ends. Only the wait this receipt
 * still holds open keeps the revision parked; a person's or the agent's own
 * cancellation carries neither marker and stays a recorded result.
 */
export function cancelledWithoutVerdict(
	attempt: {
		id: string;
		outcome: string | null;
		metadata?: Record<string, unknown> | null;
	},
	previous?: {
		attemptId?: string;
		waitResponseId?: string;
		waitReleasedAt?: number;
	},
): boolean {
	if (attempt.outcome === "waiting_on_user") return true;
	if (attempt.outcome !== "cancelled") return false;
	if (attempt.metadata?.agentTurnStarted === false) return true;
	const commit = attempt.metadata?.tediCommit;
	if (isRecord(commit) && commit.state === "needs_review") return true;
	const result = attempt.metadata?.laneResult;
	if (!isRecord(result)) return false;
	if (result.outcome === "deferred" || result.outcome === "blocked")
		return true;
	return (
		result.outcome === "waiting_on_user" &&
		(previous?.attemptId !== attempt.id ||
			previous.waitResponseId !== undefined ||
			previous.waitReleasedAt !== undefined)
	);
}
