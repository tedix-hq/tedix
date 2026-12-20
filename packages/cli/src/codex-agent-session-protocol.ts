import type { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AgentTurn } from "./agent-adapter";
import { subagentsIn, toolEvent } from "./codex-agent-events";
import { textInput } from "./codex-lane-thread";

export type CodexTurn = {
	id: string;
	status: string;
	error?: unknown;
	items: Array<Record<string, unknown>>;
};

export function turnInputArgs(threadId: string, { text, marker }: AgentTurn) {
	return { threadId, clientUserMessageId: marker, input: textInput(text) };
}

export function startTurnArgs(
	threadId: string,
	turn: AgentTurn,
	settings: ReturnType<typeof executionSettings>,
) {
	return {
		...turnInputArgs(threadId, turn),
		...(turn.outputSchema && { outputSchema: turn.outputSchema }),
		effort: settings.effort,
		approvalPolicy: (settings.effectivePermission ?? settings.permission)!
			.approval,
	};
}

export function threadStatusFromRead(result: unknown, id: string) {
	if (
		isRecord(result) &&
		isRecord(result.thread) &&
		result.thread.id === id &&
		isRecord(result.thread.status)
	)
		return result.thread.status;
}

export function findListedTurn(
	page: unknown,
	match: (turn: CodexTurn) => boolean,
) {
	const turns =
		isRecord(page) && Array.isArray(page.data)
			? (page.data as CodexTurn[])
			: [];
	return turns.find(
		(turn) => isRecord(turn) && Array.isArray(turn.items) && match(turn),
	);
}

export function toolEventFromNotification(
	method: string,
	turnId: string,
	item: Record<string, unknown>,
) {
	if (method === "item/started" || method === "item/completed")
		return toolEvent(
			turnId,
			item,
			method === "item/completed" ? "closed" : "open",
		);
}

export function completedTurn(
	turnId: string,
	turn: Record<string, unknown>,
): CodexTurn {
	return {
		id: turnId,
		status: String(turn.status),
		error: turn.error,
		items: Array.isArray(turn.items) ? turn.items : [],
	};
}

export function stallSubagents(turn: CodexTurn | undefined) {
	if (
		!turn ||
		turn.status !== "inProgress" ||
		!turn.items.every(
			(item) =>
				isRecord(item) &&
				(["userMessage", "agentMessage", "reasoning", "plan"].includes(
					String(item.type),
				) ||
					["completed", "failed", "declined", "interrupted"].includes(
						String(item.status),
					)),
		)
	)
		return;
	const candidates = new Map<string, boolean>();
	for (const item of turn.items)
		if (item.type === "collabAgentToolCall")
			for (const [id, open] of subagentsIn(item)) candidates.set(id, open);
	return candidates;
}
