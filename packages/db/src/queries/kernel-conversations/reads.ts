import { and, desc, eq, isNull, lt, ne, notLike, or } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type KernelConversation,
	kernelConversations,
} from "../../schema/kernel-conversations";

export type KernelConversationRow = KernelConversation;
export interface KernelConversationCursor {
	lastMessageAt: string;
	conversationId: string;
}

export async function getKernelConversation(
	db: DbClient,
	input: { organizationId: string; conversationId: string },
): Promise<KernelConversation | undefined> {
	const table = coreTable(db, kernelConversations);
	const [row] = await db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.conversationId, input.conversationId),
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
): Promise<KernelConversation[]> {
	const table = coreTable(db, kernelConversations);
	const hiddenPrefixes = input.hiddenPrefixes ?? [];
	const isHidden = (conversationId: string) =>
		hiddenPrefixes.some((prefix) => conversationId.startsWith(prefix));
	const cursorCondition = input.cursor
		? or(
				lt(table.lastMessageAt, input.cursor.lastMessageAt),
				and(
					eq(table.lastMessageAt, input.cursor.lastMessageAt),
					lt(table.conversationId, input.cursor.conversationId),
				),
			)
		: undefined;
	const rows = await db
		.select()
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				isNull(table.deletedAt),
				input.includeArchived ? undefined : isNull(table.archivedAt),
				input.excludeAutomated
					? or(isNull(table.origin), ne(table.origin, "agent"))
					: undefined,
				input.workspaceId
					? eq(table.workspaceId, input.workspaceId)
					: undefined,
				// LIKE has no wildcards to escape here: every prefix is literal
				// `[a-z-]` plus `:`, so a caller cannot smuggle in `%` or `_`.
				...hiddenPrefixes.map((prefix) =>
					notLike(table.conversationId, `${prefix}%`),
				),
				cursorCondition,
			),
		)
		.orderBy(desc(table.lastMessageAt), desc(table.conversationId))
		.limit(input.limit);
	return rows.filter((row) => !row.deletedAt && !isHidden(row.conversationId));
}
