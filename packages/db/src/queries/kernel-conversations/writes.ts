import { isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { kernelConversations as conversations } from "../../schema-pg/core";
import type { KernelConversationOrigin } from "../../schema/kernel-conversations";
import { kernelConversationRowId } from "./row-id";

/**
 * Merge rule for the conversation-origin stamp on an existing row.
 *
 * - `human` always wins and is not conditional: the moment a human operator
 *   sends into a conversation it is theirs, whatever created it.
 * - `agent` is first-writer-only. It never overwrites an existing stamp, and
 *   it never stamps a row that already has messages but no stamp — those are
 *   pre-column rows that read as human, and reclassifying them would delete
 *   real chats from the operator's view.
 */
function originConflictValue(origin: KernelConversationOrigin) {
	if (origin === "human") return sql`'human'`;
	return sql`CASE WHEN ${conversations.origin} IS NOT NULL THEN ${conversations.origin} WHEN ${conversations.messageCount} = 0 THEN 'agent' ELSE NULL END`;
}

export interface RecordKernelConversationMessageParams {
	organizationId: string;
	conversationId: string;
	channel: string | null;
	createdAt: string;
	provisionalTitle: string | null;
	/**
	 * Origin of the turn that produced this event, or `null` when the event
	 * carries no stamp (assistant completions and replayed events). A
	 * `null` origin leaves the column exactly as it is — it never writes a
	 * default, because an unstamped column already reads as human.
	 */
	origin?: KernelConversationOrigin | null;
	workpieceKind?: "gadget" | "output" | null;
	workpieceId?: string | null;
}

export async function recordKernelConversationMessage(
	db: DbClient,
	input: RecordKernelConversationMessageParams,
): Promise<void> {
	await buildRecordKernelConversationMessageStatement(db, input);
}

/**
 * Unexecuted recency/count bump for one message event, for `db.batch()`
 * composition. Not idempotent: the caller composes it only for an event it
 * knows is being inserted for the first time.
 */
export function buildRecordKernelConversationMessageStatement(
	db: DbClient,
	input: RecordKernelConversationMessageParams,
) {
	const updatedAt = new Date().toISOString();
	const origin = input.origin ?? null;
	return db
		.insert(conversations)
		.values({
			id: kernelConversationRowId(input.organizationId, input.conversationId),
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			...(input.provisionalTitle
				? { title: input.provisionalTitle, titleSource: "provisional" as const }
				: {}),
			channel: input.channel,
			...(origin ? { origin } : {}),
			...(input.workpieceKind
				? { workpieceKind: input.workpieceKind, workpieceId: input.workpieceId }
				: {}),
			lastMessageAt: input.createdAt,
			messageCount: 1,
			createdAt: input.createdAt,
			updatedAt,
		})
		.onConflictDoUpdate({
			target: conversations.id,
			// A permanent-delete tombstone is terminal. Late runtime frames must
			// not repopulate its content-free projection.
			setWhere: isNull(conversations.deletedAt),
			set: {
				lastMessageAt: sql`CASE WHEN ${conversations.lastMessageAt} < ${input.createdAt} THEN ${input.createdAt} ELSE ${conversations.lastMessageAt} END`,
				messageCount: sql`${conversations.messageCount} + 1`,
				channel: sql`COALESCE(${input.channel}, ${conversations.channel})`,
				...(origin ? { origin: originConflictValue(origin) } : {}),
				...(input.workpieceKind
					? {
							workpieceKind: input.workpieceKind,
							workpieceId: input.workpieceId ?? null,
						}
					: {}),
				...(input.provisionalTitle
					? {
							title: sql`CASE WHEN ${conversations.title} IS NULL AND ${conversations.titleSource} IS NULL AND ${conversations.messageCount} = 0 THEN ${input.provisionalTitle} ELSE ${conversations.title} END`,
							titleSource: sql`CASE WHEN ${conversations.title} IS NULL AND ${conversations.titleSource} IS NULL AND ${conversations.messageCount} = 0 THEN 'provisional' ELSE ${conversations.titleSource} END`,
						}
					: {}),
				updatedAt,
			},
		});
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
	const updatedAt = new Date().toISOString();
	const pinnedAt = input.pinned ? input.createdAt : null;
	await db
		.insert(conversations)
		.values({
			id: kernelConversationRowId(input.organizationId, input.conversationId),
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			lastMessageAt: input.createdAt,
			messageCount: 0,
			pinnedAt,
			createdAt: input.createdAt,
			updatedAt,
		})
		.onConflictDoUpdate({
			target: conversations.id,
			set: { pinnedAt, updatedAt },
		});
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
	const updatedAt = new Date().toISOString();
	const archivedAt = input.archived ? input.createdAt : null;
	await db
		.insert(conversations)
		.values({
			id: kernelConversationRowId(input.organizationId, input.conversationId),
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			lastMessageAt: input.createdAt,
			messageCount: 0,
			archivedAt,
			createdAt: input.createdAt,
			updatedAt,
		})
		.onConflictDoUpdate({
			target: conversations.id,
			set: { archivedAt, updatedAt },
		});
}

export async function recordKernelConversationTitle(
	db: DbClient,
	input: {
		organizationId: string;
		conversationId: string;
		createdAt: string;
		title: string;
		titleSource: "rename" | "autoTitle";
	},
): Promise<void> {
	const updatedAt = new Date().toISOString();
	const values = {
		id: kernelConversationRowId(input.organizationId, input.conversationId),
		organizationId: input.organizationId,
		conversationId: input.conversationId,
		title: input.title,
		titleSource: input.titleSource,
		lastMessageAt: input.createdAt,
		messageCount: 0,
		createdAt: input.createdAt,
		updatedAt,
	};
	if (input.titleSource === "rename") {
		await db
			.insert(conversations)
			.values(values)
			.onConflictDoUpdate({
				target: conversations.id,
				set: { title: input.title, titleSource: input.titleSource, updatedAt },
			});
		return;
	}
	await db
		.insert(conversations)
		.values(values)
		.onConflictDoUpdate({
			target: conversations.id,
			set: {
				title: sql`CASE WHEN ${conversations.titleSource} = 'rename' THEN ${conversations.title} ELSE ${input.title} END`,
				titleSource: sql`CASE WHEN ${conversations.titleSource} = 'rename' THEN ${conversations.titleSource} ELSE 'autoTitle' END`,
				updatedAt,
			},
		});
}
