import type { RunnerProvider } from "../schemas/runner-providers";

type Gateway = NonNullable<RunnerProvider["gateway"]>;

/** Scan the suffix once, leaving any slashes inside the URL alone. */
export function trimTrailingSlashes(value: string): string {
	let end = value.length;
	while (end > 0 && value[end - 1] === "/") end--;
	return value.slice(0, end);
}

/**
 * Where a customer gateway answers OpenAI-style chat calls, and which
 * organization secret holds its key. Cloudflare AI Gateway's compat endpoint
 * takes the Cloudflare API token as a bearer key (stored provider keys, logs
 * and caching stay on the customer's gateway).
 */
export function gatewayEndpoint(gateway: Gateway): {
	/** No trailing slash; `/chat/completions` and `/models` hang off it. */
	baseUrl: string;
	secretRef: string;
	/** Extra request header name to the organization secret holding its value. */
	headerSecretRefs: Record<string, string>;
} {
	if (gateway.type === "cloudflare-ai-gateway")
		return {
			baseUrl: `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(gateway.accountId)}/${encodeURIComponent(gateway.gatewayId)}/compat`,
			secretRef: gateway.tokenSecretRef,
			headerSecretRefs: gateway.headerSecretRefs ?? {},
		};
	return {
		baseUrl: trimTrailingSlashes(gateway.baseUrl),
		secretRef: gateway.keySecretRef,
		headerSecretRefs: gateway.headerSecretRefs ?? {},
	};
}
