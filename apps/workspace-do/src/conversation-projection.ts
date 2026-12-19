import type { KernelConversationRow } from "@tedix/db/queries/kernel-conversations/reads";
import type { listConversationArtifactPins } from "@tedix/db/queries/conversation-artifact-pins";
import type { listConversationCapabilities } from "@tedix/db/queries/conversation-capabilities";
import type { listConversationSessionPolicies } from "@tedix/db/queries/conversation-session-policies";
import type { WorkspaceStorage } from "./runtime";

type ConversationPinRows = Awaited<
	ReturnType<typeof listConversationArtifactPins>
>;

export interface ConversationPolicyProjection {
	capabilities: Awaited<ReturnType<typeof listConversationCapabilities>>;
	sessionPolicies: Awaited<ReturnType<typeof listConversationSessionPolicies>>;
}

export interface ConversationProjection {
	conversation: KernelConversationRow;
	pins?: ConversationPinRows;
	policy?: ConversationPolicyProjection;
}

function policyKey(conversationId: string): string {
	const key = `kernel-conversation-projection:${conversationId}`;
	return `${key.length}:${key}:policy`;
}

/** Revocation, deletion or a lost role removes the copy so it is never served stale. */
export function dropConversationPolicyProjection(
	storage: WorkspaceStorage,
	conversationId: string,
): void {
	storage.delete(policyKey(conversationId));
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
	if (projection.policy)
		storage.put(
			policyKey(projection.conversation.conversationId),
			projection.policy,
		);
	return {
		conversation: storage.get<KernelConversationRow>(key)!,
		...(projection.policy
			? {
					policy: storage.get<ConversationPolicyProjection>(
						policyKey(projection.conversation.conversationId),
					)!,
				}
			: {}),
		...(projection.pins
			? { pins: storage.get<ConversationPinRows>(`${key.length}:${key}:pins`)! }
			: {}),
	};
}
