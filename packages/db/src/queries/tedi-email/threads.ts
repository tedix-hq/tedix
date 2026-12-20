import type { SQL } from "drizzle-orm";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { anyIds, coreStore } from "../../core-store/dialect";
import {
	type TediEmailMessage,
	tediEmailAttachments,
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema/tedi-email";
import {
	type NormalizedTediEmailThread,
	normalizeEmailSubject,
	type TediEmailMessageWithAttachments,
} from "./recipients";
import {
	emailThreadMatch,
	markTediEmail,
	searchTediEmail,
	TediEmailTargetNotFoundError,
} from "./search-and-mark";
import {
	clampLimit,
	normalizeStoredMessage,
	normalizeStoredThread,
} from "./storage-normalization";

// Keep existing mailbox callers on this module's import path.
export {
	emailThreadMatch,
	markTediEmail,
	searchTediEmail,
	TediEmailTargetNotFoundError,
};

export async function listTediEmailThreads(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		status?: "open" | "archived" | "spam" | "all";
		unread?: boolean;
		query?: string;
		cursor?: string;
		limit?: number;
	},
): Promise<{
	threads: Array<
		NormalizedTediEmailThread & {
			latestMessage: TediEmailMessageWithAttachments | null;
		}
	>;
	nextCursor: string | null;
}> {
	const limit = clampLimit(input.limit);
	const conditions: SQL[] = [
		eq(tediEmailThreads.tediId, input.tediId),
		eq(tediEmailThreads.organizationId, input.organizationId),
	];
	if (input.status && input.status !== "all") {
		conditions.push(eq(tediEmailThreads.status, input.status));
	}
	if (input.unread) {
		conditions.push(sql`${tediEmailThreads.unreadCount} > 0`);
	}
	const separator = input.cursor?.indexOf("|") ?? -1;
	if (input.cursor && separator >= 0) {
		conditions.push(
			sql`(${tediEmailThreads.lastMessageAt}, ${tediEmailThreads.id}) < (${input.cursor.slice(0, separator)}, ${input.cursor.slice(separator + 1)})`,
		);
	}
	if (input.query?.trim()) {
		// `instr`, not LIKE: D1 caps a LIKE/GLOB pattern at 50 bytes, so a 48+
		// character subject search failed as a D1_ERROR.
		conditions.push(
			coreStore(db) === "postgres"
				? sql`strpos(lower(${tediEmailThreads.subjectNorm}), lower(${normalizeEmailSubject(input.query)})) > 0`
				: sql`instr(lower(${tediEmailThreads.subjectNorm}), lower(${normalizeEmailSubject(input.query)})) > 0`,
		);
	}

	const rows = await db
		.select()
		.from(tediEmailThreads)
		.where(and(...conditions))
		.orderBy(desc(tediEmailThreads.lastMessageAt), desc(tediEmailThreads.id))
		.limit(limit + 1);

	const page = rows.slice(0, limit);
	const latest = page.length
		? await db
				.select()
				.from(tediEmailMessages)
				.where(
					and(
						eq(tediEmailMessages.organizationId, input.organizationId),
						eq(tediEmailMessages.tediId, input.tediId),
						anyIds(
							db,
							tediEmailMessages.threadId,
							page.map((thread) => thread.id),
						),
						sql`${tediEmailMessages.id} = (
							SELECT latest.id FROM tedi_email_messages latest
							WHERE latest.thread_id = ${tediEmailMessages.threadId}
							  AND latest.organization_id = ${tediEmailMessages.organizationId}
							  AND latest.tedi_id = ${tediEmailMessages.tediId}
							ORDER BY latest.created_at DESC NULLS LAST, latest.id DESC LIMIT 1
						)`,
					),
				)
		: [];
	const messages = await attachMessages(db, latest);
	const byThread = new Map(
		messages.map((message) => [message.threadId, message]),
	);
	const threads = page.map((thread) => ({
		...normalizeStoredThread(thread),
		latestMessage: byThread.get(thread.id) ?? null,
	}));

	const last = page.at(-1);
	return {
		threads,
		nextCursor:
			rows.length > limit && last ? `${last.lastMessageAt}|${last.id}` : null,
	};
}

async function attachMessages(
	db: DbClient,
	messages: TediEmailMessage[],
): Promise<TediEmailMessageWithAttachments[]> {
	if (!messages.length) return [];
	const attachments = await db
		.select()
		.from(tediEmailAttachments)
		.where(
			anyIds(
				db,
				tediEmailAttachments.messageId,
				messages.map((message) => message.id),
			),
		)
		.orderBy(tediEmailAttachments.createdAt);
	const byMessage = new Map<string, typeof attachments>();
	for (const attachment of attachments) {
		const group = byMessage.get(attachment.messageId) ?? [];
		group.push(attachment);
		byMessage.set(attachment.messageId, group);
	}
	return messages.map((message) => ({
		...normalizeStoredMessage(message),
		attachments: byMessage.get(message.id) ?? [],
	}));
}

export async function getTediEmailThread(
	db: DbClient,
	input: { threadId: string; tediId: string; organizationId: string },
): Promise<{
	thread: NormalizedTediEmailThread;
	messages: TediEmailMessageWithAttachments[];
} | null> {
	const thread = await db.query.tediEmailThreads.findFirst({
		where: {
			id: input.threadId,
			tediId: input.tediId,
			organizationId: input.organizationId,
		},
	});
	if (!thread) return null;
	const messages = await db
		.select()
		.from(tediEmailMessages)
		.where(
			and(
				eq(tediEmailMessages.threadId, input.threadId),
				eq(tediEmailMessages.organizationId, input.organizationId),
				eq(tediEmailMessages.tediId, input.tediId),
			),
		)
		.orderBy(tediEmailMessages.createdAt);
	return {
		thread: normalizeStoredThread(thread),
		messages: await attachMessages(db, messages),
	};
}
