/** Gateway settings without the secret name, which Tedix picks per gateway. */
export type GatewaySettings =
	| { type: "cloudflare-ai-gateway"; accountId: string; gatewayId: string }
	| { type: "openai-compatible"; baseUrl: string };

/** What the gateway answered when Tedix listed its models and called one. */
export type GatewayTest = {
	status: string;
	models: string[];
	modelsError?: string;
	call: { ok: boolean; model: string | null; error?: string };
};
