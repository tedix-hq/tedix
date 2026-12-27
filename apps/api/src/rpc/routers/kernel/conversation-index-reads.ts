import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	type KernelConversationCursor,
	type KernelConversationRow,
	listKernelConversationPage,
} from "@tedix/db/queries/kernel-conversations/reads";
import type { BaseContext } from "../../orpc";
import { EPHEMERAL_HOME_CONVERSATION_PREFIXES } from "./conversation-ids";

/** Composite keyset cursor separator — never appears in an ISO timestamp. */
const CURSOR_SEPARATOR = "|";

export function encodeKernelConversationCursor(
	row: KernelConversationCursor,
): string {
	return `${row.lastMessageAt}${CURSOR_SEPARATOR}${row.conversationId}`;
}

export function parseKernelConversationCursor(
	cursor: string | undefined,
): KernelConversationCursor | null {
	if (!cursor) return null;
	const separatorAt = cursor.indexOf(CURSOR_SEPARATOR);
	if (separatorAt <= 0 || separatorAt === cursor.length - 1) {
		throw baseErrorConstructors.BAD_REQUEST({
			message: "Invalid conversation cursor",
		});
	}
	return {
		lastMessageAt: cursor.slice(0, separatorAt),
		// The conversation id may itself contain the separator; only the first
		// occurrence splits (ISO timestamps never contain it).
		conversationId: cursor.slice(separatorAt + 1),
	};
}

/**
 * Indexed keyset page read: `ORDER BY last_message_at DESC, conversation_id
 * DESC`, cursor `(last_message_at, conversation_id) < (cursor)`.
 */
export async function selectKernelConversationIndexPage(
	db: BaseContext["db"],
	input: {
		organizationId: string;
		cursor: KernelConversationCursor | null;
		limit: number;
		workspaceId?: string;
		includeArchived?: boolean;
		excludeAutomated?: boolean;
	},
): Promise<KernelConversationRow[]> {
	return listKernelConversationPage(db, {
		...input,
		hiddenPrefixes: EPHEMERAL_HOME_CONVERSATION_PREFIXES,
	});
}
