import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import {
	VENDOR_KEY_ORIGINS,
	type VendorKeyProvider,
} from "@tedix/api-contract/schemas/provider-execution";
import type { RecordGatewayUsageInput } from "@tedix/api-contract/schemas/runtime-entitlements";
import { trimTrailingSlashes } from "@tedix/api-contract/utils/gateway-endpoint";
import {
	assertProviderDispatchReady,
	type ProviderBeforeDispatch,
} from "./gateway-transport";
import { isGeminiModel, signGeminiToolCalls } from "./gemini-tool-signatures";

/** Token counts of one gateway call; absent counts stay null. */
export interface GatewayCallUsage {
	inputTokens: number | null;
	outputTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
}

/**
 * Cloudflare authenticates the gateway token separately from the upstream
 * provider. An Authorization header would override the gateway's stored key.
 */
export function applyGatewayKey(
	headers: Headers,
	url: string,
	apiKey: string,
	extraHeaders?: Readonly<Record<string, string>>,
) {
	for (const name of [...headers.keys()])
		if (name.startsWith("cf-aig-")) headers.delete(name);
	headers.delete("api-key");
	headers.delete("x-api-key");
	if (new URL(url).hostname === "gateway.ai.cloudflare.com") {
		headers.delete("authorization");
		headers.set("cf-aig-authorization", `Bearer ${apiKey}`);
		headers.set("cf-aig-collect-log-payload", "false");
	} else {
		headers.set("authorization", `Bearer ${apiKey}`);
	}
	// The gateway's own extra headers (OpenRouter `X-Title`, Portkey config).
	// They never replace the key headers set above.
	for (const [name, value] of Object.entries(extraHeaders ?? {})) {
		const lower = name.toLowerCase();
		if (
			lower === "authorization" ||
			lower === "api-key" ||
			lower === "x-api-key" ||
			lower.startsWith("cf-aig-")
		)
			continue;
		headers.set(name, value);
	}
}

const count = (value: unknown): number | null =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;

/** Token counts from an OpenAI Chat Completions body or stream chunk. */
export function chatCompletionsUsage(body: unknown): GatewayCallUsage | null {
	if (!body || typeof body !== "object") return null;
	const event = body as {
		usage?: unknown;
		choices?: Array<{ usage?: unknown }>;
	};
	const usage = event.usage ?? event.choices?.[0]?.usage;
	if (!usage || typeof usage !== "object") return null;
	const u = usage as Record<string, unknown>;
	const inputTokens = count(u.prompt_tokens);
	const outputTokens = count(u.completion_tokens);
	if (inputTokens === null && outputTokens === null) return null;
	const details = u.prompt_tokens_details as
		| Record<string, unknown>
		| undefined;
	return {
		inputTokens,
		outputTokens,
		cacheReadTokens:
			count(details?.cached_tokens) ?? (inputTokens !== null ? 0 : null),
		cacheWriteTokens: inputTokens !== null ? 0 : null,
	};
}

/** Native Messages and Responses report usage in their message or response events. */
export function nativeProviderUsage(
	vendor: "anthropic" | "openai",
	body: unknown,
	previous: GatewayCallUsage | null,
): GatewayCallUsage | null {
	if (!body || typeof body !== "object") return previous;
	const event = body as {
		usage?: unknown;
		message?: { usage?: unknown };
		response?: { usage?: unknown };
	};
	const raw = event.usage ?? event.message?.usage ?? event.response?.usage;
	if (!raw || typeof raw !== "object") return previous;
	const usage = raw as Record<string, unknown>;
	const input = count(usage.input_tokens);
	const details = usage.input_tokens_details as
		| Record<string, unknown>
		| undefined;
	const cacheRead =
		vendor === "anthropic"
			? (count(usage.cache_read_input_tokens) ?? previous?.cacheReadTokens ?? 0)
			: (count(details?.cached_tokens) ?? 0);
	// Azure OpenAI names prompt-cache writes inside input_tokens_details.
	const cacheWrite =
		count(usage.cache_creation_input_tokens) ??
		count(details?.cache_write_tokens) ??
		previous?.cacheWriteTokens ??
		0;
	return {
		inputTokens:
			input === null
				? (previous?.inputTokens ?? null)
				: vendor === "anthropic"
					? input + cacheRead + cacheWrite
					: input,
		outputTokens: count(usage.output_tokens) ?? previous?.outputTokens ?? null,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
	};
}

/**
 * The same response, read once more on the way through for its usage: the
 * last `usage` of an event stream, or the usage of a JSON body. `onDone` runs
 * once: when the body has been read to its end, when the reader cancels, or
 * when the source errors, with the usage seen so far.
 */
export function tapGatewayUsage(
	response: Response,
	onDone: (
		usage: GatewayCallUsage | null,
		end: "eof" | "cancel" | "error",
	) => void | Promise<void>,
	readUsage: (
		body: unknown,
		previous: GatewayCallUsage | null,
	) => GatewayCallUsage | null = chatCompletionsUsage,
): Response {
	if (!response.body) {
		void onDone(null, "eof");
		return response;
	}
	const stream = (response.headers.get("content-type") ?? "").includes(
		"text/event-stream",
	);
	const decoder = new TextDecoder();
	let buffer = "";
	let usage: GatewayCallUsage | null = null;
	const readLine = (line: string) => {
		const data = stream ? /^data:\s*(.*)$/.exec(line)?.[1] : line;
		if (!data || data === "[DONE]") return;
		try {
			usage = readUsage(JSON.parse(data), usage) ?? usage;
		} catch {
			// Not a JSON event; the reply passes on unchanged.
		}
	};
	const reader = response.body.getReader();
	let cancelled = false;
	let settlement: Promise<void> | undefined;
	const finish = (end: "eof" | "cancel" | "error") =>
		(settlement ??= Promise.resolve(onDone(usage, end)));
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			let result: ReadableStreamReadResult<Uint8Array>;
			try {
				result = await reader.read();
			} catch (cause) {
				await finish("error");
				controller.error(cause);
				return;
			}
			if (cancelled) return;
			if (result.done) {
				buffer += decoder.decode();
				readLine(buffer.trim());
				await finish("eof");
				if (!cancelled) controller.close();
				return;
			}
			buffer += decoder.decode(result.value, { stream: true });
			if (stream) {
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) readLine(line.trim());
			}
			controller.enqueue(result.value);
		},
		async cancel(reason) {
			cancelled = true;
			await Promise.all([finish("cancel"), reader.cancel(reason)]);
		},
	});
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/** Send an admitted native vendor request and report the usage carried by its reply. */
export async function fetchDirectVendorKey(
	request: Request,
	vendor: VendorKeyProvider,
	record: (
		usage: Omit<RecordGatewayUsageInput, "organizationId" | "executionId">,
	) => void | Promise<void>,
): Promise<Response> {
	if (new URL(request.url).origin !== VENDOR_KEY_ORIGINS[vendor])
		throw new Error("Vendor request does not match its admitted origin");
	for (const name of [...request.headers.keys()])
		if (name.startsWith("cf-aig-")) request.headers.delete(name);
	const started = Date.now();
	const report = (usage: GatewayCallUsage | null, success: boolean) =>
		record({
			usage,
			success,
			occurredAt: new Date(started).toISOString(),
			callDurationMs: Date.now() - started,
		});
	let response: Response;
	try {
		response = await fetch(new Request(request, { redirect: "manual" }));
	} catch (error) {
		await report(null, false);
		throw error;
	}
	if (!response.ok) {
		await report(null, false);
		return response;
	}
	return tapGatewayUsage(
		response,
		(usage) => report(usage, true),
		(body, previous) => {
			if (vendor !== "google-ai-studio")
				return nativeProviderUsage(vendor, body, previous);
			const usage = (body as { usageMetadata?: Record<string, unknown> } | null)
				?.usageMetadata;
			if (!usage) return previous;
			const candidates = count(usage.candidatesTokenCount);
			const thoughts = count(usage.thoughtsTokenCount);
			return {
				inputTokens:
					count(usage.promptTokenCount) ?? previous?.inputTokens ?? null,
				outputTokens:
					candidates !== null || thoughts !== null
						? (candidates ?? 0) + (thoughts ?? 0)
						: (previous?.outputTokens ?? null),
				cacheReadTokens:
					count(usage.cachedContentTokenCount) ??
					previous?.cacheReadTokens ??
					0,
				cacheWriteTokens: 0,
			};
		},
	);
}

/** One admitted call: the key to send and where its usage goes. */
export interface AdmittedGatewayCall {
	apiKey: string;
	/** Extra request headers of the gateway (OpenRouter `X-Title`). */
	extraHeaders?: Readonly<Record<string, string>>;
	signal?: AbortSignal;
	beforeDispatch?: ProviderBeforeDispatch;
	record: (
		usage: GatewayCallUsage | null,
		success: boolean,
		callDurationMs: number,
	) => void;
}

/**
 * A chat model on the organization's own gateway: OpenAI Chat Completions at
 * `baseUrl`, sent straight to the gateway (it is the customer's, so its logs
 * show the call) with the key admission hands out per call. `model` is the
 * gateway's model id. Refuses a private, local or Tedix address.
 */
export function customerGatewayModel(input: {
	baseUrl: string;
	model: string;
	authorize: (request: {
		body: string;
		signal: AbortSignal | null | undefined;
	}) => Promise<AdmittedGatewayCall>;
}) {
	const baseURL = trimTrailingSlashes(input.baseUrl);
	const expected = `${baseURL}/chat/completions`;
	const blocked = modelRouteTargetBlockReason(expected);
	if (blocked) throw new Error(blocked);
	const fetchImpl: typeof fetch = async (url, init) => {
		if (
			String(url) !== expected ||
			init?.method !== "POST" ||
			typeof init.body !== "string"
		)
			throw new Error("Unexpected gateway SDK request");
		const request = JSON.parse(init.body);
		if (request.model !== input.model)
			throw new Error("Gateway request does not match its model");
		signGeminiToolCalls(request, input.model);
		const body = JSON.stringify(request);
		init.signal?.throwIfAborted();
		const admitted = await input.authorize({ body, signal: init.signal });
		const headers = new Headers(init.headers);
		applyGatewayKey(headers, expected, admitted.apiKey, admitted.extraHeaders);
		assertProviderDispatchReady(admitted.beforeDispatch);
		const signal = admitted.signal ?? init.signal;
		signal?.throwIfAborted();
		const started = Date.now();
		let response: Response;
		try {
			response = await fetch(expected, {
				...init,
				body,
				headers,
				signal,
				// Workers rejects `redirect: "error"`; "manual" returns a redirect
				// as a non-ok response the SDK rejects.
				redirect: "manual",
			});
		} catch (error) {
			admitted.record(null, false, Date.now() - started);
			throw error;
		}
		if (!response.ok) {
			admitted.record(null, false, Date.now() - started);
			return response;
		}
		return tapGatewayUsage(response, (usage) =>
			admitted.record(usage, true, Date.now() - started),
		);
	};
	const settings = {
		baseURL,
		// Replaced per call by the organization's key in the fetch above.
		apiKey: "organization-key",
		fetch: fetchImpl,
		name: "gateway",
	};
	// The OpenAI client drops Gemini's tool call signatures; the compatible one
	// returns them. OpenAI's own models need the OpenAI client's parameters.
	const languageModel = isGeminiModel(input.model)
		? createOpenAICompatible({
				...settings,
				includeUsage: true,
				supportsStructuredOutputs: true,
			}).chatModel(input.model)
		: createOpenAI(settings).chat(input.model);
	return wrapLanguageModel({
		model: languageModel,
		middleware: defaultSettingsMiddleware({
			settings: { maxOutputTokens: 4096 },
		}),
	});
}
