import type { WorkspaceChatState } from "@/lib/workspace-chat-state";

export type ComposerPrompt = { id: string; text: string };

export function composerPromptHistory(
	state: WorkspaceChatState,
	conversationId: string | null,
) {
	const prompts = state.turns
		.filter((turn) => turn.conversationId === conversationId)
		.flatMap((turn) => [
			...(turn.runReport || turn.commandReport || turn.handedFrom
				? []
				: [{ ...turn, id: turn.turnId, at: turn.startedAt }]),
			...(turn.added ?? []).map((message) => ({
				...message,
				id: message.messageId,
			})),
		]);
	if (state.conversationId === conversationId) {
		for (const message of state.queued)
			prompts.push({ ...message, id: message.messageId });
	}
	const entries: ComposerPrompt[] = [];
	for (const prompt of prompts.sort(
		(a, b) => Date.parse(a.at) - Date.parse(b.at),
	)) {
		if (
			prompt.authorKind !== "person" ||
			(prompt.authorId !== "" && prompt.authorId !== state.viewerId)
		)
			continue;
		const text = prompt.text.trim();
		if (!text) continue;
		if (entries.at(-1)?.text === text) entries.pop();
		entries.push({ id: prompt.id, text });
	}
	return entries;
}
