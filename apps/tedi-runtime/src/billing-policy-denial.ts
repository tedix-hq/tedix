import {
	RuntimeEntitlementDenialCodeSchema,
	type AuthorizeRuntimeInferenceResponse,
	monthlyCreditCapPath,
	billingPolicyDenialDetail,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";

export class BillingAdmissionError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "BillingAdmissionError";
		this.code = code;
	}
}

export const BILLING_POLICY_DENIED_STOP_REASON = "billing_policy_denied";

type BillingPolicyDenialCode = Extract<
	AuthorizeRuntimeInferenceResponse,
	{ allowed: false }
>["code"];

export interface BillingPolicyDeniedWorkflowResult {
	text: string;
	stopReason: typeof BILLING_POLICY_DENIED_STOP_REASON;
	error: string;
	billingCode: BillingPolicyDenialCode;
}

const BILLING_POLICY_DENIAL_CODES = new Set<BillingPolicyDenialCode>(
	RuntimeEntitlementDenialCodeSchema.options,
);

export const BILLING_POLICY_DENIED_MESSAGE =
	"Inference blocked by billing policy: ";

function errorMessage(error: unknown): string {
	try {
		if (error instanceof Error) return error.message;
		if (
			error &&
			typeof error === "object" &&
			typeof (error as { message?: unknown }).message === "string"
		) {
			return (error as { message: string }).message;
		}
		return String(error);
	} catch {
		return "Inference blocked by billing policy";
	}
}

/** The billing-policy denial code of a refused inference, or null. */
export function billingPolicyDenialCode(
	error: unknown,
): BillingPolicyDenialCode | null {
	if (
		error instanceof BillingAdmissionError &&
		BILLING_POLICY_DENIAL_CODES.has(error.code as BillingPolicyDenialCode)
	) {
		return error.code as BillingPolicyDenialCode;
	}
	const message = errorMessage(error);
	const marker = message.indexOf(BILLING_POLICY_DENIED_MESSAGE);
	if (marker === -1) return null;
	const candidate = message
		.slice(marker + BILLING_POLICY_DENIED_MESSAGE.length)
		.match(/^[a-z_]+/)?.[0];
	return candidate &&
		BILLING_POLICY_DENIAL_CODES.has(candidate as BillingPolicyDenialCode)
		? (candidate as BillingPolicyDenialCode)
		: null;
}

/**
 * Convert a policy denial into a successful native Workflow step result.
 *
 * Durable Object RPC does not promise to preserve custom Error prototypes, so
 * the classifier accepts both the local BillingAdmissionError and its stable
 * serialized message. Service/binding/response failures stay retryable.
 */
export function billingPolicyDeniedWorkflowResult(
	error: unknown,
): BillingPolicyDeniedWorkflowResult | null {
	const billingCode = billingPolicyDenialCode(error);
	if (!billingCode) return null;
	const cap = monthlyCreditCapPath(billingCode);
	return {
		text: cap
			? `${runtimeInferenceDenialMessage(billingCode)} ${cap}`
			: billingCode.startsWith("eu_") ||
				  billingCode === "residency_policy_unavailable"
				? errorMessage(error)
						.replace(
							/^.*?Inference blocked by billing policy: [a-z_]+(?: — )?/,
							"",
						)
						.replace(
							/^(?:EU_PROVIDER_[A-Z_]+|RESIDENCY_POLICY_UNAVAILABLE): /,
							"",
						)
						.trim() || runtimeInferenceDenialMessage(billingCode)
				: `I couldn't complete that turn. ${[runtimeInferenceDenialMessage(billingCode), billingPolicyDenialDetail(errorMessage(error))].filter(Boolean).join(" ")} An organization owner can review Billing at /admin/billing.`,
		stopReason: BILLING_POLICY_DENIED_STOP_REASON,
		error: errorMessage(error),
		billingCode,
	};
}

export function isBillingPolicyDeniedWorkflowResult(
	result: unknown,
): result is BillingPolicyDeniedWorkflowResult {
	if (!result || typeof result !== "object") return false;
	const value = result as Record<string, unknown>;
	return (
		value.stopReason === BILLING_POLICY_DENIED_STOP_REASON &&
		typeof value.text === "string" &&
		value.text.trim().length > 0 &&
		typeof value.error === "string" &&
		typeof value.billingCode === "string" &&
		BILLING_POLICY_DENIAL_CODES.has(
			value.billingCode as BillingPolicyDenialCode,
		)
	);
}
