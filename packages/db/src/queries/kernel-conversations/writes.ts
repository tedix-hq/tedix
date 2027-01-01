import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { kernelConversations as conversations } from "../../schema-pg/tables/kernel";
import type { KernelConversationOrigin } from "../../schema/kernel-conversations";
import { kernelConversationRowId } from "./row-id";

const isConversation = (input: {
	organizationId: string;
	conversationId: string;
}) =>
	eq(
		conversations.id,
		kernelConversationRowId(input.organizationId, input.conversationId),
	);

export interface RecordKernelConversationMessageParams {
	organizationId: string;
	conversationId: string;
	channel: string | null;
	createdAt: string;
	/**
	 * Who sent this message, or `null` when the event carries no stamp
	 * (assistant completions and replayed events). A person who writes in a
	 * chat makes it theirs; an agent never takes one over.
	 */
	origin?: KernelConversationOrigin | null;
}

export async function recordKernelConversationMessage(
	db: DbClient,
	input: RecordKernelConversationMessageParams,
): Promise<void> {
	await buildRecordKernelConversationMessageStatement(db, input);
}

/**
 * Unexecuted recency/count bump of an older Home chat for one message event,
 * for `db.batch()` composition. It never adds a chat: new ones are kept in
 * workspaces. Not idempotent: the caller composes it only for an event it
 * knows is being inserted for the first time.
 */
export function buildRecordKernelConversationMessageStatement(
	db: DbClient,
	input: RecordKernelConversationMessageParams,
) {
	return (
		db
			.update(conversations)
			.set({
				lastMessageAt: sql`CASE WHEN ${conversations.lastMessageAt} < ${input.createdAt} THEN ${input.createdAt} ELSE ${conversations.lastMessageAt} END`,
				messageCount: sql`${conversations.messageCount} + 1`,
				channel: sql`COALESCE(${input.channel}, ${conversations.channel})`,
				...(input.origin === "human" ? { origin: "human" as const } : {}),
				updatedAt: new Date().toISOString(),
			})
			// A permanent-delete tombstone is terminal. Late runtime frames must
			// not repopulate its content-free projection.
			.where(and(isConversation(input), isNull(conversations.deletedAt)))
	);
}

export async function recordKernelConversationDeleted(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		createdAt: string;
		deletedAt: string;
	},
): Promise<void> {
	const updatedAt = new Date().toISOString();
	await db
		.insert(conversations)
		.values({
			id: kernelConversationRowId(input.organizationId, input.conversationId),
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			title: null,
			titleSource: null,
			lastMessageAt: input.createdAt,
			messageCount: 0,
			deletedAt: input.deletedAt,
			createdAt: input.createdAt,
			updatedAt,
		})
		.onConflictDoUpdate({
			target: conversations.id,
			set: {
				deletedAt: sql`COALESCE(${conversations.deletedAt}, ${input.deletedAt})`,
				updatedAt,
			},
		});
}

export async function recordKernelConversationPinned(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		createdAt: string;
		pinned: boolean;
	},
): Promise<void> {
	await db
		.update(conversations)
		.set({
			pinnedAt: input.pinned ? input.createdAt : null,
			updatedAt: new Date().toISOString(),
		})
		.where(isConversation(input));
}

export async function recordKernelConversationArchived(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		createdAt: string;
		archived: boolean;
	},
): Promise<void> {
	await db
		.update(conversations)
		.set({
			archivedAt: input.archived ? input.createdAt : null,
			updatedAt: new Date().toISOString(),
		})
		.where(isConversation(input));
}

export async function recordKernelConversationTitle(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		title: string;
	},
): Promise<void> {
	await db
		.update(conversations)
		.set({
			title: input.title,
			titleSource: "rename",
			updatedAt: new Date().toISOString(),
		})
		.where(isConversation(input));
}
