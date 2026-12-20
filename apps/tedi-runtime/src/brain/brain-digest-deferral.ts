import { billingPolicyDenialCode } from "../billing-policy-denial.js";

/** DO KV key holding a billing deferral of the digest compile. */
export const BRAIN_DIGEST_BILLING_DEFERRAL_KEY =
	"memory:brain-digest:billing-deferral";

/**
 * A digest compile refused by billing waits for the next monthly budget
 * period, or until a later model call is admitted and clears this record.
 */
export interface BrainDigestBillingDeferral {
	billingCode: string;
	retryAtMs: number;
}

export function brainDigestBillingDeferral(
	error: unknown,
	nowMs: number,
): BrainDigestBillingDeferral | null {
	const billingCode = billingPolicyDenialCode(error);
	if (!billingCode) return null;
	const now = new Date(nowMs);
	return {
		billingCode,
		retryAtMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
	};
}

export function isBrainDigestDeferred(
	deferral: BrainDigestBillingDeferral | undefined,
	nowMs: number,
): boolean {
	return typeof deferral?.retryAtMs === "number" && nowMs < deferral.retryAtMs;
}
