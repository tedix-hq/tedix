import { aiGatewayHttpError } from "./gateway-transport";
import {
	type WorkersAiTransportToolCall,
	toArgsObject,
} from "./tool-call-recovery";
import type {
	WorkersAiTransportRequest,
	WorkersAiTransportResult,
} from "./transport-types";

function numOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface ChatUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	completion_tokens_details?: { reasoning_tokens?: number };
	prompt_tokens_details?: { cached_tokens?: number };
}

interface ReasoningContent {
	reasoning_content?: string | null;
	reasoning?: string | null;
}

export function reasoningContent(
	message: ReasoningContent | undefined,
): string | undefined {
	for (const value of [message?.reasoning_content, message?.reasoning]) {
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

export function normalizedUsage(
	usage: ChatUsage | undefined,
): WorkersAiTransportResult["usage"] {
	const reasoningTokens = numOrNull(
		usage?.completion_tokens_details?.reasoning_tokens,
	);
	const cachedInputTokens = numOrNull(
		usage?.prompt_tokens_details?.cached_tokens,
	);
	return {
		promptTokens: numOrNull(usage?.prompt_tokens),
		completionTokens: numOrNull(usage?.completion_tokens),
		...(reasoningTokens !== null ? { reasoningTokens } : {}),
		...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
	};
}

// ── Gateway (OpenAI-compatible) response shapes ──────────────────────────────
interface OpenAiChatResponse {
	choices?: Array<{
		message?: ReasoningContent & {
			content?: string | null;
			tool_calls?: Array<{
				id?: string;
				type?: string;
				function?: { name?: string; arguments?: string };
			}>;
		};
		finish_reason?: string | null;
	}>;
	usage?: ChatUsage;
}

// ── Binding (unwrapped) response shape ───────────────────────────────────────
export interface BindingResponse extends ReasoningContent {
	response?: string | null;
	tool_calls?: Array<{ name?: string; arguments?: unknown }>;
	usage?: ChatUsage;
	/** Some models/proxied binding paths return the OpenAI chat shape instead of
	 * `{response}` (observed live: llama-3.1-8b-fast via the local remote-AI
	 * binding — completion_tokens > 0 but `response` absent). */
	choices?: OpenAiChatResponse["choices"];
}

export function openAiToolCalls(
	message: NonNullable<OpenAiChatResponse["choices"]>[number]["message"],
): WorkersAiTransportToolCall[] {
	return (message?.tool_calls ?? []).map((tc, i) => ({
		id: tc.id ?? `call_${i}_${tc.function?.name ?? "tool"}`,
		name: tc.function?.name ?? "",
		arguments: toArgsObject(tc.function?.arguments),
	}));
}

/** Both transports share fields; only their model/stream envelope differs. */
export function chatBody(
	modelId: string,
	req: WorkersAiTransportRequest,
	gateway: boolean,
): Record<string, unknown> {
	const body: Record<string, unknown> = gateway
		? { model: modelId, messages: req.messages }
		: { messages: req.messages, stream: false };
	if (req.tools && req.tools.length > 0) body.tools = req.tools;
	if (req.tool_choice !== undefined) body.tool_choice = req.tool_choice;
	if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens;
	if (req.temperature !== undefined) body.temperature = req.temperature;
	if (req.response_format !== undefined)
		body.response_format = req.response_format;
	if (req.reasoning_effort !== undefined)
		body.reasoning_effort = req.reasoning_effort;
	return body;
}

export async function readChatCompletion(
	response: Response,
	label: string,
	requestBody: string,
): Promise<WorkersAiTransportResult> {
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw aiGatewayHttpError(
			label,
			response.status,
			response.statusText,
			detail,
			requestBody,
		);
	}
	const body = await response.text();
	let data: OpenAiChatResponse;
	try {
		data = JSON.parse(body) as OpenAiChatResponse;
	} catch {
		throw aiGatewayHttpError(
			label,
			response.status,
			response.statusText,
			"Invalid JSON response",
		);
	}
	return chatCompletionResult(data);
}

/** Parse an OpenAI-shaped chat completion into the normalized result. */
function chatCompletionResult(
	data: OpenAiChatResponse,
): WorkersAiTransportResult {
	const message = data.choices?.[0]?.message;
	const reasoning = reasoningContent(message);
	const finishReason = data.choices?.[0]?.finish_reason;
	return {
		text: typeof message?.content === "string" ? message.content : "",
		...(reasoning ? { reasoning } : {}),
		...(finishReason ? { finishReason } : {}),
		toolCalls: openAiToolCalls(message),
		usage: normalizedUsage(data.usage),
	};
}
