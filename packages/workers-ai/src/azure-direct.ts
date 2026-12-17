import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type { RecordProviderKeyUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	chatCompletionsUsage,
	nativeProviderUsage,
	tapGatewayUsage,
} from "./customer-gateway";
import {
	assertProviderDispatchReady,
	type ProviderBeforeDispatch,
} from "./gateway-transport";

export function isDirectAzure(execution: ProviderExecutionIdentity): boolean {
	return (
		execution.provider === "azure-openai" &&
		execution.transportKind === "direct-https"
	);
}

/** Send only to the exact Azure origin and deployment returned by admission. */
export async function fetchDirectAzure(input: {
	execution: ProviderExecutionIdentity;
	apiKey: string | null;
	body: string;
	signal?: AbortSignal | null;
	beforeDispatch?: ProviderBeforeDispatch;
	usage: Pick<RecordProviderKeyUsageInput, "organizationId" | "executionId">;
	recordUsage: (usage: RecordProviderKeyUsageInput) => Promise<void>;
}): Promise<Response> {
	const { execution } = input;
	const resource = execution.providerResource;
	if (
		!isDirectAzure(execution) ||
		!resource ||
		resource === AZURE_ORGANIZATION_KEY_RESOURCE ||
		!execution.deployment ||
		execution.providerOrigin !== `https://${resource}.openai.azure.com` ||
		!input.apiKey
	)
		throw new Error(
			"Direct Azure requires an admitted organization credential and destination",
		);
	const chat = execution.apiKind === "azure-chat";
	const payload = JSON.parse(input.body);
	if (!chat && payload.model !== execution.deployment)
		throw new Error("Azure request deployment differs from admission");
	const startedAt = Date.now();
	input.signal?.throwIfAborted();
	assertProviderDispatchReady(input.beforeDispatch);
	const response = await fetch(
		`${execution.providerOrigin}/openai/v1/${chat ? "chat/completions" : "responses"}`,
		{
			method: "POST",
			headers: { "content-type": "application/json", "api-key": input.apiKey },
			body: chat
				? JSON.stringify({ ...payload, model: execution.deployment })
				: input.body,
			signal: input.signal,
			redirect: "manual",
		},
	);
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel();
		throw new Error(`Azure OpenAI redirect rejected (HTTP ${response.status})`);
	}
	if (!response.ok) return response;
	return tapGatewayUsage(
		response,
		async (usage) => {
			if (usage?.inputTokens == null || usage.outputTokens == null) return;
			try {
				await input.recordUsage({
					...input.usage,
					inputTokens: usage.inputTokens,
					outputTokens: usage.outputTokens,
					cachedInputTokens: usage.cacheReadTokens ?? 0,
					callDurationMs: Date.now() - startedAt,
				});
			} catch {
				console.error(
					"Direct Azure usage write failed",
					input.usage.executionId,
				);
			}
		},
		chat
			? chatCompletionsUsage
			: (body, previous) => nativeProviderUsage("openai", body, previous),
	);
}
