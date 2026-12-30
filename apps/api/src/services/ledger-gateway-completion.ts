import {
	screenRequest,
	type ScreenContext,
	type ScreenModel,
} from "@tedix/api-contract/utils/mac-control";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import {
	azureDirectExecutionIdentity,
	azureExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type { RuntimeEntitlementUsageSourceSchema } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	aiGatewayCustomCost,
	regionalAzureGatewayUrl,
	resolveAiGatewayTransport,
	type AiGatewayTransportEnv,
} from "@tedix/workers-ai/gateway-transport";
import type { z } from "zod";
import { isDirectAzure } from "@tedix/workers-ai/azure-direct";
import { fetchKernelDirectAzure } from "../rpc/routers/kernel/llm-azure";
import {
	applyKernelProviderCredential,
	kernelProviderRate,
	kernelRegionalExecution,
} from "../rpc/routers/kernel/billing-execution";
import { reserveKernelBilling } from "../rpc/routers/kernel/billing-reservation";
import { observeApiResponse } from "./ended-call-report";
import { kernelGatewayMetadata } from "../rpc/routers/kernel/gateway-attribution";

export type LedgerGatewayEnv = AiGatewayTransportEnv &
	CoreStoreEnv & {
		TEDIX_BILLING_SETTLEMENT_MODE?: string;
		SECRETS_MASTER_KEY?: string;
		AI_GATEWAY_LLM_ID?: string;
		AZURE_OPENAI_RESOURCE?: string;
	};

/**
 * The caller owns organization egress admission before invoking this transport.
 * Each call is admitted as a provider execution so Gateway cost ingestion can
 * attribute and price its log from that record. Admission picks the route:
 * Tedix's Azure resource through Gateway BYOK, or the organization's own
 * Azure key on Providers, which this sends to that key's resource with that
 * key so the call is never booked to one account and sent on another.
 */
export async function fetchLedgerGatewayCompletion(
	env: LedgerGatewayEnv,
	input: {
		organizationId: string;
		/** Gateway `source` label for this call. */
		source: string;
		billingSource: z.infer<typeof RuntimeEntitlementUsageSourceSchema>;
		/** Member whose own agent session this call reads; billed to them. */
		userId?: string;
		/** `<harness>:<session key>` of that session. */
		sessionKey?: string;
	} & (
		| {
				screen: ScreenContext;
				screenModel: ScreenModel;
				/** Ask for the reply as server-sent events. */
				stream?: boolean;
				/** Ends the call when the person's request ends. */
				signal?: AbortSignal;
		  }
		| { model: string; system: string; prompt: string }
	),
): Promise<Response | null> {
	const gatewayId = env.AI_GATEWAY_LLM_ID ?? "";
	const transport = resolveAiGatewayTransport(env, gatewayId, "azure-openai");
	const resource = env.AZURE_OPENAI_RESOURCE?.trim().toLowerCase();
	const url =
		transport && resource && /^[a-z0-9-]+$/.test(resource)
			? `${transport.providerRoot}/${resource}/openai/v1/responses`
			: null;
	const request =
		"screen" in input
			? screenRequest(input.screen, input.screenModel, input.stream)
			: {
					model: input.model,
					instructions: input.system,
					input: input.prompt,
					max_output_tokens: 6000,
					reasoning: { effort: "low" },
				};
	const body = JSON.stringify(request);
	const timeout = AbortSignal.timeout(24_000);
	const signal =
		"screen" in input && input.signal
			? AbortSignal.any([timeout, input.signal])
			: timeout;
	const admitted = await reserveKernelBilling(env, {
		context: {
			organizationId: input.organizationId,
			source: input.source,
			...(input.userId ? { userId: input.userId } : {}),
			...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
		},
		source: input.billingSource,
		execution:
			transport && url
				? azureExecutionIdentity({
						url,
						model: request.model,
						accountId: env.AI_GATEWAY_ACCOUNT_ID,
						gatewayId,
						transportKind: transport.kind,
					})
				: azureDirectExecutionIdentity(request.model, "azure-responses"),
		body,
	});
	const routed = kernelRegionalExecution(admitted);
	if (routed && isDirectAzure(routed))
		return fetchKernelDirectAzure(env, admitted, routed, body, signal);
	if (!transport || !url) return null;
	if (
		routed &&
		(routed.provider !== "azure-openai" || !routed.providerResource)
	)
		throw new Error("Ledger model calls have no route for this provider");
	const rate = kernelProviderRate(admitted);
	const headers = new Headers({
		"content-type": "application/json",
		"cf-aig-authorization": `Bearer ${transport.authorization}`,
		"cf-aig-no-wholesale": "true",
		...("screen" in input
			? { "cf-aig-collect-log-payload": "false", "cf-aig-skip-cache": "true" }
			: {}),
		"cf-aig-metadata": JSON.stringify(kernelGatewayMetadata(admitted)),
		...(rate ? { "cf-aig-custom-cost": aiGatewayCustomCost(rate) } : {}),
	});
	// The admitted key replaces Gateway BYOK; without one, BYOK pays.
	const ownCredential = applyKernelProviderCredential(admitted, headers);
	if (routed && !ownCredential)
		throw new Error("Ledger model route was admitted without its credential");
	const response = await transport.fetch(
		routed ? regionalAzureGatewayUrl(url, routed) : url,
		{
			method: "POST",
			headers,
			body,
			signal,
			// A redirect would carry the organization's key elsewhere.
			...(routed ? { redirect: "manual" as const } : {}),
		},
	);
	if (routed && response.status >= 300 && response.status < 400) {
		await response.body?.cancel();
		throw new Error(`Azure OpenAI redirect rejected (HTTP ${response.status})`);
	}
	return observeApiResponse(env, admitted, response);
}
