import {
	ProviderExecutionIdentitySchema,
	WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
} from "@tedix/api-contract/schemas/provider-execution";
import { capOutputTokens } from "@tedix/api-contract/utils/output-token-limit";
import { serializeException } from "@tedix/worker-kit/logger";
/**
 * Workers AI transport.
 *
 * ONE way to call a Cloudflare Workers AI model from a Worker, with a
 * gateway-vs-binding choice made per call:
 *
 *   - PREFERRED — the AI Gateway OpenAI-compatible endpoint
 *     (`…/{gateway}/workers-ai/v1/chat/completions`). This routes Workers AI
 *     through the SAME authenticated AI Gateway the Azure path already uses, so
 *     Workers-AI spend is counted + observable under unified billing. The
 *     transport is resolved by `resolveAiGatewayTransport`: the Workers AI
 *     binding when `AI_GATEWAY_BINDING_PROVIDERS` lists `workers-ai` (no token,
 *     no public hop), otherwise the public HTTPS endpoint with the
 *     authenticated-gateway token (`CF_AI_GATEWAY_TOKEN` →
 *     `cf-aig-authorization`) AND a Workers-AI API token (`CF_WORKERS_AI_TOKEN`
 *     → `Authorization`, BYOK).
 *   - FALLBACK — the token-free `env.AI` binding (`env.AI.run(...)`). Used when
 *     any gateway prerequisite is absent so local dev / a missing secret still
 *     works.
 *
 * Both paths accept the SAME OpenAI-shaped `messages`/`tools` and return a
 * normalized {@link WorkersAiTransportResult}.
 *
 * TWO SEAMS ARE THE CALLER'S, and they are the only ones:
 *
 *   - ATTRIBUTION — {@link WorkersAiTransportRequest.attribution} is a
 *     PRE-NORMALIZED `Record<string, string>`. Each app owns its own encoder
 *     (including the AI-Gateway five-entry cap) because the surface tag and the
 *     defaults around it are app policy. This file only serializes what it is
 *     handed, and emits nothing when handed nothing.
 *   - AUTHORIZATION — {@link WorkersAiClient.authorize} is REQUIRED, never
 *     optional. An optional hook is a hook a caller forgets, and a forgotten
 *     one means UNMETERED inference. A caller that genuinely has no billing
 *     plane passes an explicit no-op.
 *
 * Nothing here branches on which app is calling.
 */

import { chatBody } from "./chat-completion";
import { callViaBinding, callViaGateway, callViaOwnKey } from "./chat-dispatch";
import {
	type AiGatewayTransport,
	assertProviderDispatchReady,
} from "./gateway-transport";
import {
	type WorkersAiClient,
	authorizedProviderDispatch,
} from "./key-authorization";
import {
	recoverBareJsonToolCallText,
	recoverInlineToolCallTokens,
} from "./tool-call-recovery";
import type {
	WorkersAiTransportRequest,
	WorkersAiTransportResult,
} from "./transport-types";
import { gatewayId, workersAiGatewayTransport } from "./workers-ai-gateway";

/**
 * Call a Workers AI model, preferring the authenticated AI Gateway OpenAI
 * endpoint and falling back to the token-free `env.AI` binding. Returns a
 * normalized `{ text, toolCalls, usage }`.
 *
 * Payload validation precedes `client.authorize` so a locally rejected request
 * never reserves paid inference. Authorization still precedes every dispatch.
 */
export async function callWorkersAi(
	client: WorkersAiClient,
	modelId: string,
	req: WorkersAiTransportRequest,
): Promise<WorkersAiTransportResult> {
	const requestSignal = req.signal;
	requestSignal?.throwIfAborted();
	const { env } = client;
	const transport = workersAiGatewayTransport(env);
	const tedixRoute = transport !== null || Boolean(env.AI);
	if (!tedixRoute && !client.ownKeyFromProviders)
		throw new Error("env.AI binding is missing");
	const body = chatBody(modelId, req, transport !== null);
	const serialized = JSON.stringify(body);
	requestSignal?.throwIfAborted();
	const authorization = await client.authorize({
		execution: ProviderExecutionIdentitySchema.parse({
			provider: "workers-ai",
			requestModel: modelId,
			// Without Tedix's account, an own-key call names a placeholder that
			// admission replaces with the key's account, or refuses.
			gatewayAccountId:
				env.AI_GATEWAY_ACCOUNT_ID?.trim() ||
				(client.ownKeyFromProviders
					? WORKERS_AI_ORGANIZATION_KEY_ACCOUNT
					: undefined),
			gatewayId: gatewayId(env) ?? null,
			transportKind: transport
				? transport.kind === "binding"
					? "gateway-binding"
					: "gateway-https"
				: "workers-ai-binding",
			apiKind: "workers-ai-chat",
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		}),
		model: modelId,
		body: serialized,
		attribution: req.attribution,
		signal: requestSignal,
	});
	// Admission can await a reservation; cancellation during it must not send.
	requestSignal?.throwIfAborted();
	const dispatch = authorizedProviderDispatch(
		client.beforeDispatch,
		authorization,
		requestSignal,
	);
	dispatch.signal?.throwIfAborted();
	const authorized: WorkersAiTransportRequest = {
		...req,
		attribution: authorization.attribution,
		signal: dispatch.signal,
	};
	// Keep the resolved transport and its receiver; add only this request's wire guard.
	const authorizedTransport: AiGatewayTransport | null = transport
		? {
				...transport,
				fetch: (input, init) => {
					assertProviderDispatchReady(dispatch.beforeDispatch);
					return transport.fetch(input, init);
				},
			}
		: null;
	const ownKey = authorization.ownKey;
	// Admission left the call on Tedix's account, which this deployment cannot reach.
	if (!ownKey && !tedixRoute)
		throw new Error(
			"Workers AI runs here only on the organization's own key, and admission did not hand one out",
		);
	const { maxOutputTokens } = authorization;
	const sent =
		maxOutputTokens === undefined
			? serialized
			: capOutputTokens(serialized, maxOutputTokens);
	const startedAt = Date.now();
	const result = ownKey
		? await callViaOwnKey(
				ownKey,
				modelId,
				authorized,
				// The account endpoint takes the gateway's OpenAI-shaped body.
				JSON.stringify(chatBody(modelId, req, true)),
				dispatch.beforeDispatch,
			)
		: authorizedTransport
			? await callViaGateway(
					env,
					authorizedTransport,
					modelId,
					authorized,
					sent,
				)
			: await callViaBinding(
					env,
					modelId,
					authorized,
					maxOutputTokens === undefined
						? body
						: (JSON.parse(sent) as typeof body),
					dispatch.beforeDispatch,
				);
	if (!ownKey) await authorization.reportEndedCall?.(result.usage);
	if (ownKey && client.recordOwnKeyUsage)
		await client
			.recordOwnKeyUsage({
				organizationId: ownKey.organizationId,
				executionId: ownKey.executionId,
				usage: result.usage,
				callDurationMs: Date.now() - startedAt,
			})
			.catch((error) => {
				console.error("[workers-ai] own-key usage not recorded", {
					executionId: ownKey.executionId,
					exception: serializeException(error),
				});
			});
	const recovered = recoverInlineToolCallTokens(result);
	return req.tools && req.tools.length > 0
		? recoverBareJsonToolCallText(recovered)
		: recovered;
}
