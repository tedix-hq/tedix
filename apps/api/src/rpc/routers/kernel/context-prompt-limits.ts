/**
 * Chars reserved for the route-planner SYSTEM_PROMPT. Keep this module
 * independent of the planner and renderer. The budget test catches prompt
 * growth past the reserve.
 */
export const SYSTEM_PROMPT_RESERVE_CHARS = 9_900;

/**
 * Tokens held back from the window for the planner's completion. The route
 * decision is a small typed object, but an `answer_in_home` route's
 * operator-facing answer text is produced by the same call, so the reserve
 * covers both. (The comment this replaces estimated 1 500 for completion alone.)
 */
const RESERVED_COMPLETION_TOKENS = 2_000;

/** Context window of the Azure Home planner deployment (`azure-openai/gpt-5.6-luna`). */
const AZURE_CONTEXT_WINDOW_TOKENS = 128_000;

/**
 * Context window of the Workers AI fallback the planner uses when Azure is
 * unavailable (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) — 24 000 tokens per
 * Cloudflare's model documentation.
 *
 * This lane is why the budget is now derived per-model rather than fixed. While
 * history was capped at ~4 KB the fallback could never overflow; with the cap
 * gone, sending an Azure-sized prompt down this lane would hard-fail the turn.
 */
export const WORKERS_AI_CONTEXT_WINDOW_TOKENS = 24_000;

/** Prompt budget for a model with the given context window. */
export function maxPromptTokensForWindow(contextWindowTokens: number): number {
	return Math.max(0, contextWindowTokens - RESERVED_COMPLETION_TOKENS);
}

/**
 * Default prompt budget: the Azure window minus the completion reserve.
 *
 * `estimateContextChars` counts the system prompt reserve against this budget
 * alongside the rendered context, conversation history, and operator message.
 */
export const DEFAULT_MAX_PROMPT_TOKENS = maxPromptTokensForWindow(
	AZURE_CONTEXT_WINDOW_TOKENS,
);
