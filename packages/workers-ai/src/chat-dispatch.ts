import { workersAiKeyChatUrl } from "@tedix/api-contract/schemas/provider-execution";
import {
	type BindingResponse,
	normalizedUsage,
	openAiToolCalls,
	readChatCompletion,
	reasoningContent,
} from "./chat-completion";
import {
	type AiGatewayTransport,
	type ProviderBeforeDispatch,
	assertProviderDispatchReady,
} from "./gateway-transport";
import type { WorkersAiOwnKey } from "./key-authorization";
import {
	type WorkersAiTransportToolCall,
	toArgsObject,
} from "./tool-call-recovery";
import type {
	WorkersAiTransportEnv,
	WorkersAiTransportRequest,
	WorkersAiTransportResult,
} from "./transport-types";
import { gatewayId, presentAttribution } from "./workers-ai-gateway";

export async function callViaGateway(
	env: WorkersAiTransportEnv,
	transport: AiGatewayTransport,
	modelId: string,
	req: WorkersAiTransportRequest,
	serialized: string,
): Promise<WorkersAiTransportResult> {
	// Same provider-native path on either transport; the binding root just omits
	// the account id.
	const url = `${transport.providerRoot}/v1/chat/completions`;

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"cf-aig-authorization": `Bearer ${transport.authorization}`,
	};
	// The HTTPS workers-ai passthrough also needs the Workers-AI BYOK token; the
	// binding channel is already authenticated for this account.
	if (transport.kind === "https") {
		headers.Authorization = `Bearer ${env.CF_WORKERS_AI_TOKEN?.trim()}`;
	}
	const attribution = presentAttribution(req.attribution);
	if (attribution) headers["cf-aig-metadata"] = JSON.stringify(attribution);

	const response = await transport.fetch(url, {
		method: "POST",
		headers,
		body: serialized,
		signal: req.signal,
	});
	return readChatCompletion(
		response,
		`workers-ai gateway ${modelId}`,
		serialized,
	);
}

/**
 * A call on the organization's own Cloudflare account: Cloudflare's
 * OpenAI-compatible endpoint with the organization's API token. Only that
 * token leaves; Tedix's gateway and Workers AI credentials never apply.
 */
export async function callViaOwnKey(
	ownKey: WorkersAiOwnKey,
	modelId: string,
	req: WorkersAiTransportRequest,
	serialized: string,
	beforeDispatch: ProviderBeforeDispatch,
): Promise<WorkersAiTransportResult> {
	const headers = new Headers({ "Content-Type": "application/json" });
	ownKey.applyCredential(headers);
	assertProviderDispatchReady(beforeDispatch);
	const response = await fetch(workersAiKeyChatUrl(ownKey.execution), {
		method: "POST",
		headers,
		body: serialized,
		signal: req.signal,
		// A redirect would carry the token elsewhere; "manual" returns it unfollowed.
		redirect: "manual",
	});
	return readChatCompletion(
		response,
		`workers-ai account ${modelId}`,
		serialized,
	);
}

export async function callViaBinding(
	env: WorkersAiTransportEnv,
	modelId: string,
	req: WorkersAiTransportRequest,
	inputs: Record<string, unknown>,
	beforeDispatch?: ProviderBeforeDispatch,
): Promise<WorkersAiTransportResult> {
	if (!env.AI) {
		throw new Error("workers-ai transport: env.AI binding is missing");
	}

	// Account id + gateway id alone (no auth tokens) still tag the binding call
	// for gateway observability, even when the full authenticated gateway path
	// (usingWorkersAiGateway) isn't configured. `metadata` mirrors the SAME
	// attribution the HTTP gateway path sends via `cf-aig-metadata` — without
	// it, binding-fallback calls land in the gateway logs with no attribution at
	// all.
	const accountId = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const gwId = gatewayId(env);
	const attribution = presentAttribution(req.attribution);
	const bindingOptions =
		accountId && gwId
			? {
					gateway: {
						id: gwId,
						...(attribution ? { metadata: attribution } : {}),
					},
				}
			: undefined;

	// env.AI.run is heavily overloaded; a narrow cast keeps the call typed.
	const ai = env.AI;
	const call = () => {
		assertProviderDispatchReady(beforeDispatch);
		return (
			ai.run as unknown as (
				model: string,
				body: Record<string, unknown>,
				options?: {
					gateway: {
						id: string;
						metadata?: Record<string, string | number | boolean>;
					};
				},
			) => Promise<BindingResponse>
		)(modelId, inputs, bindingOptions);
	};

	// The binding cannot cancel work already dispatched. Reject the caller's
	// wait promptly, but never dispatch an already-cancelled request or keep a
	// listener on a completed call's signal.
	const { signal } = req;
	let result: BindingResponse;
	if (signal) {
		signal.throwIfAborted();
		let rejectAbort!: (reason: unknown) => void;
		const aborted = new Promise<never>((_, reject) => {
			rejectAbort = reject;
		});
		const onAbort = () => rejectAbort(signal.reason ?? new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			// A guard may synchronously abort and throw. Attach the race to both
			// rejections even in that case, without deferring the actual dispatch.
			let dispatched: Promise<BindingResponse>;
			try {
				dispatched = call();
			} catch (error) {
				dispatched = Promise.reject(error);
			}
			result = await Promise.race([dispatched, aborted]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	} else {
		result = await call();
	}

	const reasoning =
		reasoningContent(result) || reasoningContent(result.choices?.[0]?.message);
	const toolCalls: WorkersAiTransportToolCall[] = (result.tool_calls ?? []).map(
		(tc, i) => ({
			id: `call_${i}_${tc.name ?? "tool"}`,
			name: tc.name ?? "",
			arguments: toArgsObject(tc.arguments),
		}),
	);
	return {
		// Prefer `{response}`; fall back to the OpenAI chat shape some models /
		// proxied binding paths return (content otherwise silently dropped).
		text:
			typeof result.response === "string" && result.response.length > 0
				? result.response
				: typeof result.choices?.[0]?.message?.content === "string"
					? result.choices[0].message.content
					: "",
		...(reasoning ? { reasoning } : {}),
		...(result.choices?.[0]?.finish_reason
			? { finishReason: result.choices[0].finish_reason }
			: {}),
		toolCalls: toolCalls.length
			? toolCalls
			: openAiToolCalls(result.choices?.[0]?.message),
		usage: normalizedUsage(result.usage),
	};
}
