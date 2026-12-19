import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AgentEvent } from "./agent-adapter";
import { agentFailure } from "./agent-failure";

const toolItems = new Set([
	"commandExecution",
	"fileChange",
	"mcpToolCall",
	"dynamicToolCall",
	"collabAgentToolCall",
	"webSearch",
]);

export function toolEvent(
	turnId: string,
	item: Record<string, unknown>,
	status: "open" | "closed",
): AgentEvent | undefined {
	if (typeof item.id !== "string" || !toolItems.has(String(item.type))) return;
	return {
		type: "tool",
		turnId,
		id: item.id,
		name: String(item.type),
		status,
	};
}

export function subagentsIn(item: Record<string, unknown>) {
	const states = isRecord(item.agentsStates) ? item.agentsStates : {};
	const ids = Array.isArray(item.receiverThreadIds)
		? item.receiverThreadIds
		: [];
	return new Map(
		[...new Set([...ids, ...Object.keys(states)])]
			.filter((id): id is string => typeof id === "string")
			.map((id) => {
				const state = states[id];
				return [
					id,
					!isRecord(state) ||
						![
							"interrupted",
							"completed",
							"errored",
							"shutdown",
							"notFound",
						].includes(String(state.status)),
				];
			}),
	);
}

export function messageEvent(
	turnId: string,
	item: Record<string, unknown>,
): { id: string; message: AgentEvent } | undefined {
	if (
		item.type !== "agentMessage" ||
		typeof item.text !== "string" ||
		typeof item.id !== "string"
	)
		return;
	return {
		id: item.id,
		message: {
			type: "message",
			turnId,
			role: "assistant",
			text: item.text,
			phase: typeof item.phase === "string" ? item.phase : undefined,
		},
	};
}

export function usageEvent(
	turnId: string,
	tokenUsage: unknown,
): AgentEvent | undefined {
	if (!isRecord(tokenUsage) || !isRecord(tokenUsage.last)) return;
	return {
		type: "usage",
		turnId,
		inputTokens: Number(tokenUsage.last.inputTokens) || 0,
		outputTokens: Number(tokenUsage.last.outputTokens) || 0,
	};
}

export function terminalEvent(
	turn: { id: string; status: string; error?: unknown },
	recovered?: true,
): AgentEvent {
	if (turn.status === "completed" || turn.status === "interrupted")
		return {
			type: "turn_terminal",
			turnId: turn.id,
			status: turn.status,
			...(recovered && { recovered }),
		};
	return {
		type: "turn_terminal",
		turnId: turn.id,
		status: "failed",
		failure: agentFailure(
			isRecord(turn.error)
				? Object.assign(
						new Error(String(turn.error.message ?? "Codex turn failed")),
						turn.error,
					)
				: new Error("Codex turn failed"),
			"turn",
		),
	};
}
