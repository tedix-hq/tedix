import { createMcpLogger } from "../../log";
import { requestPhaseTimings, SLOW_TOOL_CALL_MS } from "../phase-timings";
import type { ServerContext } from "../server-context";

const log = createMcpLogger("mcp.tool_call");

/**
 * Tools that hold the call open on purpose: `wait_work_item` (and its retired
 * plural alias) long-polls `workItems/wait` for up to 25 s. Such a call is slow
 * only when the gateway was slow before it, or the wait overran its window.
 */
const LONG_POLL_TOOL_WINDOW_MS: Record<string, number> = {
	wait_work_item: 25_000,
	wait_work_items: 25_000,
};

/** Registered names may carry a `<namespace>__` prefix, e.g. `tedix__wait_work_item`. */
function longPollWindowMs(toolName: string): number | undefined {
	const separator = toolName.lastIndexOf("__");
	return LONG_POLL_TOOL_WINDOW_MS[
		separator === -1 ? toolName : toolName.slice(separator + 2)
	];
}

/**
 * Name where a slow call spent its time: production keeps these timings only in
 * the response `_meta`, which nothing records. `beforeToolMs` is the gateway time
 * before the callback began; the steps are the gateway lookups inside it.
 */
export function logSlowToolCall(
	serverCtx: ServerContext,
	toolName: string,
	durationMs: number,
	beforeToolMs: number,
) {
	const windowMs = longPollWindowMs(toolName);
	const slow =
		windowMs === undefined
			? durationMs >= SLOW_TOOL_CALL_MS
			: beforeToolMs >= SLOW_TOOL_CALL_MS ||
				durationMs >= windowMs + SLOW_TOOL_CALL_MS;
	if (!slow) return;
	log.warn("Slow tool call", {
		event: "tool_call.slow",
		toolName,
		traceId: serverCtx.traceId,
		durationMs,
		beforeToolMs: Math.round(beforeToolMs),
		...requestPhaseTimings(serverCtx.ctx).slowReport(),
	});
}

/** AI-powered tool handlers may attach token usage to the result or its structured content. */
export function readTokensUsed(result: unknown): number | undefined {
	if (!result || typeof result !== "object") return undefined;
	const envelope = result as {
		tokensUsed?: unknown;
		structuredContent?: unknown;
	};
	if (
		typeof envelope.tokensUsed === "number" &&
		Number.isFinite(envelope.tokensUsed) &&
		envelope.tokensUsed >= 0
	) {
		return envelope.tokensUsed;
	}
	const sc =
		envelope.structuredContent && typeof envelope.structuredContent === "object"
			? (envelope.structuredContent as Record<string, unknown>)
			: null;
	if (!sc) return undefined;
	const direct = sc.tokensUsed;
	if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) {
		return direct;
	}
	const usage =
		sc.usage && typeof sc.usage === "object"
			? (sc.usage as Record<string, unknown>)
			: null;
	const total = usage?.totalTokens ?? usage?.total_tokens;
	return typeof total === "number" && Number.isFinite(total) && total >= 0
		? total
		: undefined;
}
