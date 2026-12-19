import type { AgentEvent } from "./agent-adapter";
import { agentFailure } from "./agent-failure";
import { isObject } from "./hooks/hook-json";

type StreamBoundary =
	| { type: "init"; sessionId: unknown }
	| Extract<AgentEvent, { type: "turn_terminal" }>;

function readUsage(
	usage: unknown,
	turnId: string,
): Extract<AgentEvent, { type: "usage" }> | undefined {
	if (!isObject(usage)) return;
	return {
		type: "usage",
		turnId,
		inputTokens: Number(usage.input_tokens) || 0,
		outputTokens: Number(usage.output_tokens) || 0,
	};
}

export function readClaudeStreamLine(
	text: string,
	{ turnId, recovered }: { turnId: string; recovered: boolean },
	emit: (event: AgentEvent) => void,
): StreamBoundary | undefined {
	let message: unknown;
	try {
		message = JSON.parse(text);
	} catch {
		return;
	}
	if (!isObject(message)) return;
	if (message.type === "stream_event" || message.type === "assistant")
		emit({ type: "activity", turnId });
	if (message.type === "system" && message.subtype === "init")
		return { type: "init", sessionId: message.session_id };
	if (
		message.type === "system" &&
		typeof message.task_id === "string" &&
		(message.subtype === "task_started" ||
			message.subtype === "task_notification")
	)
		emit({
			type: "subagent",
			turnId,
			id: message.task_id,
			status: message.subtype === "task_started" ? "open" : "closed",
		});
	const content =
		isObject(message.message) && Array.isArray(message.message.content)
			? (message.message.content as unknown[])
			: [];
	for (const part of content) {
		if (!isObject(part)) continue;
		// A recovered turn's text is replayed from its output file; it is
		// the final answer only if the result line follows.
		if (message.type === "assistant" && part.type === "text")
			emit({
				type: "message",
				turnId,
				role: "assistant",
				text: String(part.text),
				...(recovered && { phase: "commentary" }),
			});
		if (message.type === "assistant" && part.type === "tool_use")
			emit({
				type: "tool",
				turnId,
				id: String(part.id),
				status: "open",
				name: String(part.name),
			});
		if (message.type === "user" && part.type === "tool_result")
			emit({
				type: "tool",
				turnId,
				id: String(part.tool_use_id),
				status: "closed",
				name: "tool_result",
			});
	}
	if (message.type !== "result") return;
	if (
		recovered &&
		message.subtype === "success" &&
		typeof message.result === "string"
	)
		emit({
			type: "message",
			turnId,
			role: "assistant",
			text: message.result,
		});
	const usage = readUsage(message.usage, turnId);
	if (usage) emit(usage);
	return message.is_error || message.subtype !== "success"
		? {
				type: "turn_terminal",
				turnId,
				status: "failed",
				failure: agentFailure(
					new Error(String(message.result ?? message.subtype)),
					"turn",
				),
			}
		: { type: "turn_terminal", turnId, status: "completed" };
}
