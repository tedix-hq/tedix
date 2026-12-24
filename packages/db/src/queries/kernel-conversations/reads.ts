import { and, desc, eq, isNull, lt, ne, notLike, or } from "drizzle-orm";
import type { DbClient } from "../../client";
import { kernelConversations as conversations } from "../../schema-pg/core";

export type KernelConversationRow = typeof conversations.$inferSelect;
export interface KernelConversationCursor {
	lastMessageAt: string;
	conversationId: string;
}

export async function getKernelConversation(
	db: DbClient,
	input: { organizationId: string; conversationId: string },
): Promise<KernelConversationRow | undefined> {
	const [row] = await db
		.select()
		.from(conversations)
		.where(
			and(
				eq(conversations.organizationId, input.organizationId),
				eq(conversations.conversationId, input.conversationId),
			),
		)
		.limit(1);
	return row;
}

export async function listKernelConversationPage(
	db: DbClient,
	input: {
		organizationId: string;
		cursor: KernelConversationCursor | null;
		limit: number;
		workspaceId?: string;
		includeArchived?: boolean;
		excludeAutomated?: boolean;
		/**
		 * Conversation-id prefixes never shown in an operator list (CI marker-per-run
		 * smoke threads). Filtered in SQL, not after the fact, so pages remain full.
		 */
		hiddenPrefixes?: readonly string[];
	},
): Promise<KernelConversationRow[]> {
	const hiddenPrefixes = input.hiddenPrefixes ?? [];
	const isHidden = (conversationId: string) =>
		hiddenPrefixes.some((prefix) => conversationId.startsWith(prefix));
	const cursorCondition = input.cursor
		? or(
				lt(conversations.lastMessageAt, input.cursor.lastMessageAt),
				and(
					eq(conversations.lastMessageAt, input.cursor.lastMessageAt),
					lt(conversations.conversationId, input.cursor.conversationId),
				),
			)
		: undefined;
	const rows = await db
		.select()
		.from(conversations)
		.where(
			and(
				eq(conversations.organizationId, input.organizationId),
				isNull(conversations.deletedAt),
				input.includeArchived ? undefined : isNull(conversations.archivedAt),
				input.excludeAutomated
					? or(isNull(conversations.origin), ne(conversations.origin, "agent"))
					: undefined,
				input.workspaceId
					? eq(conversations.workspaceId, input.workspaceId)
					: undefined,
				// LIKE has no wildcards to escape here: every prefix is literal
				// `[a-z-]` plus `:`, so a caller cannot smuggle in `%` or `_`.
				...hiddenPrefixes.map((prefix) =>
					notLike(conversations.conversationId, `${prefix}%`),
				),
				cursorCondition,
			),
		)
		.orderBy(
			desc(conversations.lastMessageAt),
			desc(conversations.conversationId),
		)
		.limit(input.limit);
	return rows.filter((row) => !row.deletedAt && !isHidden(row.conversationId));
}
