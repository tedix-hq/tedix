import type { MemoryEntry } from "@tedix/agent-governance/types";
import type { WorkspaceStorage } from "./runtime";

export type RecalledEntry = MemoryEntry & { sourceChat?: string };

/** A workspace chat is opened under the workspace's access rules. Resolve the
 * source locally on each turn: moved and deleted chats no longer have turns here. */
export function withLessonSources(
	entries: MemoryEntry[],
	store: Pick<WorkspaceStorage, "exec">,
	workspaceId: string,
	conversationId: string,
	privateOwner: string | null,
): RecalledEntry[] {
	const recalled: RecalledEntry[] = [];
	const lessons: { entry: MemoryEntry; turnId: string }[] = [];
	for (const entry of entries) {
		const revision = entry.approved;
		if (!revision) continue;
		const { actor, source, importedFrom } = revision.provenance;
		if (
			source.surface !== "workspace_memory_chat" &&
			source.surface !== "workspace_run_report"
		) {
			recalled.push(entry);
			continue;
		}
		if (source.surface === "workspace_memory_chat" && actor.id !== privateOwner)
			continue;
		if (!importedFrom?.length && source.traceId)
			lessons.push({ entry, turnId: source.traceId });
	}
	if (!lessons.length) return recalled;
	const sources = new Map(
		store
			.exec<{ turn_id: string; conversation_id: string }>(
				"SELECT turn_id, conversation_id FROM turns WHERE turn_id IN (SELECT value FROM json_each(?))",
				JSON.stringify(lessons.map(({ turnId }) => turnId)),
			)
			.map((row) => [row.turn_id, row.conversation_id]),
	);
	for (const { entry, turnId } of lessons) {
		const sourceId = sources.get(turnId);
		if (!sourceId) continue;
		recalled.push(
			sourceId === conversationId
				? entry
				: {
						...entry,
						sourceChat: `/workspace/${encodeURIComponent(workspaceId)}?pane=chat&conversation=${encodeURIComponent(sourceId)}`,
					},
		);
	}
	return recalled;
}
