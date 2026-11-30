import type { KernelConversationRow } from "@tedix/db/queries/kernel-conversations";
import type { listConversationArtifactPins } from "@tedix/db/queries/conversation-artifact-pins";
import type { WorkspaceStorage } from "./runtime";

type ConversationPinRows = Awaited<
	ReturnType<typeof listConversationArtifactPins>
>;

export interface ConversationProjection {
	conversation: KernelConversationRow;
	pins?: ConversationPinRows;
}

/** Pilot copies occupy their own keyspace alongside native workspace chat state. */
export function storeConversationProjection(
	storage: WorkspaceStorage,
	projection: ConversationProjection,
): ConversationProjection {
	const key = `kernel-conversation-projection:${projection.conversation.conversationId}`;
	// Metadata-only reads never replace the pin snapshot from a prior pin read.
	storage.put(key, projection.conversation);
	if (projection.pins)
		storage.put(`${key.length}:${key}:pins`, projection.pins);
	return {
		conversation: storage.get<KernelConversationRow>(key)!,
		...(projection.pins
			? { pins: storage.get<ConversationPinRows>(`${key.length}:${key}:pins`)! }
			: {}),
	};
}
