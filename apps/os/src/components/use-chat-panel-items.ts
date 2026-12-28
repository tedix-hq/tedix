import { useEffect, useEffectEvent } from "react";
import { assistantLinkedOutputIds } from "@/lib/output-navigation";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { type ChatPanelItems, useChatPanel } from "./chat-panel-context";
import { latestLinkedWork, launchedRuns } from "./workspace-chat-linked-work";

/** The agent runs a chat started and the files it made or changed. */
export function chatPanelItems(turns: readonly ChatTurn[]): ChatPanelItems {
	const runs = new Map<string, ChatPanelItems["runs"][number]>();
	for (const card of latestLinkedWork(turns).reverse()) {
		if (!card.attempt) continue;
		runs.set(card.workItemId, {
			workItemId: card.workItemId,
			title: card.title,
			executor: "",
		});
	}
	const files = new Map<string, string>();
	for (const turn of turns) {
		if (turn.agentRunAsk)
			runs.set(turn.agentRunAsk.workItemId, turn.agentRunAsk);
		for (const [id, run] of launchedRuns(turn)) runs.set(id, run);
		for (const id of assistantLinkedOutputIds([
			{ role: "assistant", content: turn.reply },
		]))
			files.set(id, files.get(id) ?? "File");
		for (const approval of turn.approvals) {
			const id = approval.execution?.output?.outputId;
			if (id) files.set(id, files.get(id) ?? "File");
		}
	}
	return {
		runs: [...runs.values()].map(({ workItemId, title, executor }) => ({
			workItemId,
			title,
			executor,
		})),
		files: [...files].map(([id, title]) => ({ id, title })),
	};
}

/** Hands the open chat's runs and files to the panel beside it. */
export function useChatPanelItems(
	turns: readonly ChatTurn[],
	enabled: boolean,
) {
	const panel = useChatPanel();
	const items = enabled && panel ? JSON.stringify(chatPanelItems(turns)) : null;
	const publish = useEffectEvent((next: string) =>
		panel?.publish(JSON.parse(next) as ChatPanelItems),
	);
	useEffect(() => {
		if (items !== null) publish(items);
	}, [items]);
}
