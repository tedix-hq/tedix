import type { RunnerProvider } from "../schemas/runner-providers";

type Gateway = NonNullable<RunnerProvider["gateway"]>;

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
		baseUrl: gateway.baseUrl.replace(/\/+$/, ""),
		secretRef: gateway.keySecretRef,
		headerSecretRefs: gateway.headerSecretRefs ?? {},
	};
}
