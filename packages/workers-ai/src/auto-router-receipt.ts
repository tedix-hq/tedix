export const CLOUDFLARE_AUTO_PROVIDER_METADATA_KEY = "cloudflareAutoRouter";

export interface CloudflareAutoRouterReceipt {
	routedModel: string | null;
	routingReason: string | null;
	routingDecisionId: string | null;
	requestId: string | null;
}

export function autoRouterResponseMetadata(headers: Headers) {
	return {
		[CLOUDFLARE_AUTO_PROVIDER_METADATA_KEY]: {
			routedModel: headers.get("cf-aig-routed-model"),
			routingReason: headers.get("cf-aig-routing-reason"),
			routingDecisionId: headers.get("cf-aig-routing-decision-id"),
			requestId: headers.get("cf-aig-request-id"),
		},
	};
}

/** Read only the bounded, documented Auto Router response receipts. */
export function cloudflareAutoRouterReceipt(
	providerMetadata: unknown,
): CloudflareAutoRouterReceipt | null {
	const record = (value: unknown): Record<string, unknown> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const receipt = record(
		record(providerMetadata)[CLOUDFLARE_AUTO_PROVIDER_METADATA_KEY],
	);
	if (Object.keys(receipt).length === 0) return null;
	const value = (input: unknown, maxLength = 300): string | null => {
		if (typeof input !== "string") return null;
		const normalized = input.trim();
		return normalized ? normalized.slice(0, maxLength) : null;
	};
	const normalized = {
		routedModel: value(receipt.routedModel),
		routingReason: value(receipt.routingReason, 500),
		routingDecisionId: value(receipt.routingDecisionId),
		requestId: value(receipt.requestId),
	};
	return Object.values(normalized).some((entry) => entry !== null)
		? normalized
		: null;
}
