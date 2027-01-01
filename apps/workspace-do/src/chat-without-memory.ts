import { CallNotApplied } from "./call-failure";
import type { WorkspaceStorage } from "./runtime";

/** What the agent and the person read when such a chat is asked for memory. */
export const CHAT_WITHOUT_MEMORY =
	"This chat neither uses nor saves memory. Ask in another chat.";

/** Whether the person started this chat without memory. It stays that way. */
export function chatWithoutMemory(
	store: Pick<WorkspaceStorage, "exec">,
	conversationId: string,
): boolean {
	return (
		store.exec(
			"SELECT 1 FROM conversations WHERE id = ? AND without_memory = 1",
			conversationId,
		).length > 0
	);
}

/** A tedi's setup text without what its owner wrote about themself. */
export function withoutOwnerNotes(systemPrompt: string): string {
	return systemPrompt.replace(
		/^## USER\.md\n[\s\S]*?(?=^## [A-Z]+\.md$|(?![\s\S]))/m,
		"",
	);
}

const MEMORY_CALLS: Record<string, readonly string[] | "all"> = {
	memory: "all",
	organization: ["searchMemory", "openMemory"],
	person: ["memory", "priorities", "savePriorities"],
};

/** A tedi's own tools that read or keep what Tedix remembers. */
const MEMORY_TOOL =
	/memor|brain|knowledge|rationale|decision|lesson|expertise|(^|[._])facts?($|[._])/i;

/** Every binding call that reads or saves memory asks this first. */
export function assertChatUsesMemory(
	store: Pick<WorkspaceStorage, "exec">,
	conversationId: string,
	binding: string,
	method: string,
	input: unknown,
) {
	const methods = MEMORY_CALLS[binding];
	const tool =
		binding === "tedi" && method === "call"
			? (input as { tool?: unknown } | null | undefined)?.tool
			: undefined;
	if (
		(methods === "all" ||
			methods?.includes(method) ||
			(typeof tool === "string" && MEMORY_TOOL.test(tool))) &&
		chatWithoutMemory(store, conversationId)
	)
		throw new CallNotApplied(CHAT_WITHOUT_MEMORY);
}
