import { formatNameList } from "./format";
import type {
	ChatApproval,
	ChatTurn,
	WaitingApproval,
	WorkspaceChatState,
} from "./workspace-chat-state";

/** The newest turn still running, if any. */
export function activeTurn(state: WorkspaceChatState): ChatTurn | null {
	for (let index = state.turns.length - 1; index >= 0; index -= 1) {
		const turn = state.turns[index]!;
		if (turn.status === "running") return turn;
	}
	return null;
}

/**
 * The workspace's pending approvals for the composer tray, oldest first.
 * Staged changes are reviewed on the card in the chat that staged them.
 */
export function waitingForDecision(
	state: WorkspaceChatState,
): WaitingApproval[] {
	return state.waiting.filter(
		(request) => request.reason !== "staged_for_review",
	);
}

/** The approval the object is waiting on, if any. */
export function pendingApproval(turn: ChatTurn | null): ChatApproval | null {
	if (!turn) return null;
	return turn.approvals.find((approval) => approval.decision === null) ?? null;
}

export function elapsedLabel(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes >= 60) {
		const hours = Math.floor(minutes / 60);
		const restMinutes = minutes % 60;
		return `${hours}h ${restMinutes.toString().padStart(2, "0")}m`;
	}
	const rest = seconds % 60;
	return `${minutes}m ${rest.toString().padStart(2, "0")}s`;
}

/** The first three names and how many more: "budget.csv, notes.md and 2 other items". */
export function nameFiles(files: readonly string[], others = 0): string {
	const shown = files.slice(0, 3);
	const rest = files.length - shown.length + others;
	return formatNameList(
		rest ? [...shown, `${rest} other ${rest === 1 ? "item" : "items"}`] : shown,
	);
}

/** What is known about a finished turn. Missing parts are left out. */
export function turnDetails(
	turn: Pick<ChatTurn, "durationMs">,
	modelLabel?: string | null,
): string[] {
	return [
		turn.durationMs !== undefined
			? `Took ${elapsedLabel(turn.durationMs)}`
			: null,
		modelLabel || null,
	].filter((part): part is string => Boolean(part));
}
