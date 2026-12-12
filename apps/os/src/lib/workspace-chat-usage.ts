import type { TurnUsage, UsageTotals } from "./workspace-chat-protocol";
import type { WorkspaceChatState } from "./workspace-chat-state";

/** Totals from the object's hello: everything up to and including `cursor`. */
export function setWorkspaceUsage(
	state: WorkspaceChatState,
	usage: UsageTotals | undefined,
	cursor: number,
): WorkspaceChatState {
	return { ...state, usage: usage ?? null, usageCursor: cursor };
}

/** Adds one finished reply to a running total; old zero receipts add nothing. */
function addUsage(
	totals: UsageTotals | undefined | null,
	usage: TurnUsage,
): UsageTotals | null {
	const cost =
		usage.costUsd !== undefined && Number.isFinite(usage.costUsd)
			? usage.costUsd
			: undefined;
	if (cost === undefined && usage.inputTokens + usage.outputTokens === 0)
		return totals ?? null;
	const costUsd =
		cost === undefined ? totals?.costUsd : (totals?.costUsd ?? 0) + cost;
	const unpricedReplies =
		(totals?.unpricedReplies ?? 0) + (cost === undefined ? 1 : 0);
	return {
		inputTokens: (totals?.inputTokens ?? 0) + usage.inputTokens,
		outputTokens: (totals?.outputTokens ?? 0) + usage.outputTokens,
		...(costUsd === undefined ? {} : { costUsd }),
		...(unpricedReplies > 0 ? { unpricedReplies } : {}),
	};
}

export function addReplyToUsage(
	state: WorkspaceChatState,
	conversationId: string,
	usage: TurnUsage,
	seq: number,
): WorkspaceChatState {
	return {
		...state,
		usageCursor: seq,
		usage: addUsage(state.usage, usage),
		conversations: state.conversations.map((row) => {
			if (row.id !== conversationId) return row;
			const next = addUsage(row.usage, usage);
			return next ? { ...row, usage: next } : row;
		}),
	};
}
