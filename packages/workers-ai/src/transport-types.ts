import type { WorkersAiTransportToolCall } from "./tool-call-recovery";

/** Minimal env surface the transport reads. */
export interface WorkersAiTransportEnv {
	/**
	 * Workers AI binding. OPTIONAL: the HTTPS gateway path needs no binding at
	 * all, and a deployment may run entirely on it.
	 */
	AI?: Ai;
	AI_GATEWAY_ACCOUNT_ID?: string;
	AI_GATEWAY_LLM_ID?: string;
	CF_AI_GATEWAY_TOKEN?: string;
	CF_WORKERS_AI_TOKEN?: string;
	AI_GATEWAY_BINDING_PROVIDERS?: string;
}

/**
 * A Workers-AI chat request. `messages`/`tools` are ALREADY OpenAI-shaped (the
 * exact shape both the gateway endpoint and the `env.AI` binding accept), so the
 * transport passes them straight through.
 */
export interface WorkersAiTransportRequest {
	messages: unknown[];
	tools?: unknown[];
	tool_choice?: unknown;
	max_tokens?: number;
	temperature?: number;
	/** e.g. `{ type: "json_object" }` to constrain the model to JSON. */
	response_format?: unknown;
	/** Provider reasoning level, e.g. `low`; omitted means the model default. */
	reasoning_effort?: string;
	/** Bounds a stalled call: gateway fetch aborts natively; binding path races. */
	signal?: AbortSignal;
	/**
	 * Pre-normalized AI Gateway attribution, forwarded as `cf-aig-metadata` (or
	 * the binding's `gateway.metadata`). Absent or empty → no tag is emitted at
	 * all, never a blank one.
	 */
	attribution?: Record<string, string>;
}

export interface WorkersAiTransportResult {
	text: string;
	/** Model reasoning remains separate from assistant prose. */
	reasoning?: string;
	toolCalls: WorkersAiTransportToolCall[];
	/** Provider `finish_reason`, e.g. `length` when `max_tokens` cut it off. */
	finishReason?: string;
	usage: {
		promptTokens: number | null;
		completionTokens: number | null;
		reasoningTokens?: number;
		cachedInputTokens?: number;
	};
}
