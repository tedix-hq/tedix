import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SandboxRunResult } from "./runtime";
import { unknownActionResult } from "./call-failure";

export const MAX_TOOL_RESULT_CHARS = 32 * 1024;
/** The most characters of a step's code or result that go to the chat. */
export const STEP_DETAIL_CHARS = 4_000;

/** Said after a script for each change that is staged and not decided. */
export const WAITS_ON_CARD = "Waits on the review card, not applied:";

/** Said after a script for each of its calls whose approval card was applied. */
export const APPLIED_AFTER_CARD =
	"Applied, no longer waiting for approval. Report it as done:";

export function stepDetail(text: string): string {
	return text.length > STEP_DETAIL_CHARS
		? `${text.slice(0, STEP_DETAIL_CHARS)}\n… ${text.length - STEP_DETAIL_CHARS} more characters not shown`
		: text;
}

export function renderRun(result: SandboxRunResult): string {
	const parts: string[] = [];
	if (result.unknownCalls?.length) {
		const calls = result.unknownCalls.map(
			({ tool, count }) => `${tool}: ${count}`,
		);
		parts.push(
			`Action result unknown. ${unknownActionResult}\nUnknown calls by tool: ${calls.join(", ")}.`,
		);
	}
	if (result.logs.length) parts.push(`console:\n${result.logs.join("\n")}`);
	if (result.ok) {
		parts.push(
			`return value:\n${result.result === undefined ? "(undefined)" : JSON.stringify(result.result, null, 1)}`,
		);
	} else if (!result.unknownCalls?.length) {
		parts.push(`error: ${result.error ?? "unknown"}`);
	}
	const text = parts.join("\n\n");
	return text.length > MAX_TOOL_RESULT_CHARS
		? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[truncated ${text.length - MAX_TOOL_RESULT_CHARS} chars]`
		: text;
}

export function toolResult(
	call: ToolCall,
	text: string,
	isError: boolean,
	now: number,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError,
		timestamp: now,
	};
}
