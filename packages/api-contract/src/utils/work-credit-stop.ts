import {
	isPlanStop,
	readCreditStop,
	type RuntimeEntitlementDenialCode,
	RuntimeEntitlementDenialCodeSchema,
} from "../schemas/runtime-entitlements";

/** The stable marker inside both current and older delegation failure summaries. */
export const CREDIT_STOP_MARKER = "(monthly_credit_limit_reached)";
export const WORK_CREDIT_STOP_REASON =
	"There aren’t enough Tedix credits left for this task.";

export function workCreditStop(attempt?: {
	executorType: string;
	runtimeState?: string;
	summary?: string | null;
}) {
	if (attempt?.executorType !== "tedi" || attempt.runtimeState !== "failed")
		return null;
	return readCreditStop(attempt.summary)?.code ?? null;
}

export function isWorkCreditStop(
	attempt?: Parameters<typeof workCreditStop>[0],
) {
	return workCreditStop(attempt) !== null;
}
/** Why a tedi's task stopped when the organization has no running plan. */
export function workPlanStop(attempt?: {
	executorType: string;
	runtimeState?: string;
	summary?: string | null;
}): RuntimeEntitlementDenialCode | null {
	if (attempt?.executorType !== "tedi" || attempt.runtimeState !== "failed")
		return null;
	for (const [, marker] of attempt.summary?.matchAll(/\(([a-z_]+)\)/g) ?? []) {
		const code = RuntimeEntitlementDenialCodeSchema.safeParse(marker);
		if (code.success && isPlanStop(code.data)) return code.data;
	}
	return null;
}

/** Stored as the Attempt's metadata.failureReason when a recovery dispatch fails. */
export const WORK_DISPATCH_FAILURE_REASON =
	"Delegation recovery dispatch failed";

export function isWorkDispatchFailure(attempt?: {
	executorType: string;
	runtimeState?: string;
	metadata?: Record<string, unknown> | null;
}) {
	return (
		attempt?.executorType === "tedi" &&
		attempt.runtimeState === "failed" &&
		attempt.metadata?.failureReason === WORK_DISPATCH_FAILURE_REASON
	);
}
