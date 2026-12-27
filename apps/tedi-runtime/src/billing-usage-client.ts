import {
	CheckTurnCreditsResponseSchema,
	type RecordGatewayUsageInput,
	type ReportEndedCallInput,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	BILLING_POLICY_DENIED_MESSAGE,
	BillingAdmissionError,
} from "./billing-policy-denial";
import type { BillingReservationEnv } from "./billing-reservation-client";

/**
 * Report the tokens of a call an organization's own Workers AI key paid, so
 * its cost row and monthly spend limit see them. The call already ran: a
 * failure surfaces to the caller, which logs it and keeps the reply.
 */
export async function recordProviderKeyUsage(
	env: BillingReservationEnv,
	input: {
		organizationId: string;
		executionId: string;
		inputTokens: number;
		outputTokens: number;
		cachedInputTokens?: number;
		callDurationMs?: number;
	},
): Promise<void> {
	if (!env.API_SERVICE)
		throw new BillingAdmissionError(
			"billing_service_unavailable",
			"Recording provider key usage requires the API_SERVICE billing binding",
		);
	await callRpc<{ recorded: boolean }>(
		"runtimeEntitlements/recordProviderKeyUsage",
		input,
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			// The report is idempotent per execution.
			retry: 1,
			retryStatusCodes: [500, 503],
			headers: { "X-Service-Binding": "true", "X-Tedix-Org-Id": "system" },
		},
	);
}

/** Free the credits an ended call held but did not use; nothing is charged. */
export async function reportEndedCall(
	env: BillingReservationEnv,
	input: ReportEndedCallInput,
): Promise<void> {
	if (!env.API_SERVICE) return;
	await callRpc("runtimeEntitlements/reportEndedCall", input, {
		apiUrl: "https://api",
		fetch: serviceBindingFetch(env.API_SERVICE),
		headers: { "X-Service-Binding": "true", "X-Tedix-Org-Id": "system" },
	});
}

/**
 * Record the usage of one call to the organization's own gateway, which
 * Tedix's AI Gateway never sees, so it counts against the gateway's spend
 * limit. A failed write is logged; it never fails the answered call.
 */
export async function recordGatewayUsage(
	env: BillingReservationEnv,
	input: RecordGatewayUsageInput,
): Promise<void> {
	if (!env.API_SERVICE) return;
	try {
		await callRpc("runtimeEntitlements/recordGatewayUsage", input, {
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			retry: 1,
			retryStatusCodes: [500, 503],
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "system",
			},
		});
	} catch (error) {
		console.error("[tedi-runtime] gateway usage not recorded", {
			executionId: input.executionId,
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

/**
 * Whether a background turn of this tedi can still be paid, read before its
 * facet opens: `"allowed"`, the monthly-limit refusal it would meet, or null
 * when the check cannot answer. Callers fail open on null: the turn's own
 * paid calls are still admitted one by one.
 */
export async function readTurnCredits(
	env: Pick<BillingReservationEnv, "API_SERVICE">,
	input: { organizationId: string; tediId: string },
): Promise<"allowed" | BillingAdmissionError | null> {
	if (!env.API_SERVICE) return null;
	const reply = await callRpc<unknown>(
		"runtimeEntitlements/checkTurnCredits",
		input,
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: { "X-Service-Binding": "true", "X-Tedix-Org-Id": "system" },
		},
	).catch(() => null);
	const record = reply && typeof reply === "object" ? reply : null;
	const parsed = CheckTurnCreditsResponseSchema.safeParse(
		record && "json" in record ? record.json : record,
	);
	if (!parsed.success) return null;
	if (parsed.data.allowed) return "allowed";
	return new BillingAdmissionError(
		parsed.data.code,
		`${BILLING_POLICY_DENIED_MESSAGE}${parsed.data.code} — ${parsed.data.message}`,
	);
}
