/**
 * Tedi Email Query Helpers
 */

import type { SQL } from "drizzle-orm";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { anyIds, coreStore } from "../../core-store/dialect";
import {
	type TediEmailMessage,
	tediEmailAttachments,
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema/tedi-email";
import { toJsonRecord } from "../../utils/json";
import { prefixedColumns } from "../../utils/select";
import { recordTediEmailEvent } from "./events";
import { getTediEmailMessage } from "./messages";
import {
	type NormalizedTediEmailMessage,
	type NormalizedTediEmailThread,
	normalizeEmailSubject,
	type TediEmailMessageWithAttachments,
} from "./recipients";
import {
	clampLimit,
	normalizeStoredMessage,
	normalizeStoredThread,
} from "./storage-normalization";

export function emailThreadMatch() {
	return and(
		eq(tediEmailMessages.threadId, tediEmailThreads.id),
		eq(tediEmailMessages.organizationId, tediEmailThreads.organizationId),
		eq(tediEmailMessages.tediId, tediEmailThreads.tediId),
	);
}

async function recalcUnreadCount(
	db: DbClient,
	threadId: string,
	scope: { tediId: string; organizationId: string },
): Promise<number> {
	const rows = await db
		.select({ count: sql<number>`count(*)` })
		.from(tediEmailMessages)
		.where(
			and(
				eq(tediEmailMessages.threadId, threadId),
				eq(tediEmailMessages.tediId, scope.tediId),
				eq(tediEmailMessages.organizationId, scope.organizationId),
				eq(tediEmailMessages.direction, "inbound"),
				isNull(tediEmailMessages.readAt),
			),
		);
	const unreadCount = Number(rows[0]?.count ?? 0);
	await db
		.update(tediEmailThreads)
		.set({
			unreadCount,
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(
			and(
				eq(tediEmailThreads.id, threadId),
				eq(tediEmailThreads.tediId, scope.tediId),
				eq(tediEmailThreads.organizationId, scope.organizationId),
			),
		);
	return unreadCount;
}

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

export async function searchTediEmail(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		query: string;
		limit?: number;
	},
): Promise<
	Array<{
		message: NormalizedTediEmailMessage;
		thread: NormalizedTediEmailThread;
	}>
> {
	const limit = clampLimit(input.limit);
	// `instr`, not LIKE: D1 caps a LIKE/GLOB pattern at 50 bytes, so a 48+
	// character search (a pasted subject line) failed as a D1_ERROR.
	const q = input.query.trim().toLowerCase();
	// An empty needle matches every row (`instr(x, '')` is 1), so a
	// whitespace-only search returns no results instead.
	if (q.length === 0) return [];
	// Address lists are jsonb on Postgres; search their serialized text.
	const contains = (column: SQL) =>
		coreStore(db) === "postgres"
			? sql`strpos(lower((${column})::text), ${q}) > 0`
			: sql`instr(lower(${column}), ${q}) > 0`;
	// `prefixedColumns`, not the bare tables: selecting both under distinct TS
	// keys still emits their raw column names, so `id`, `organization_id`,
	// `tedi_id`, `status`, `created_at` and `updated_at` appeared twice and D1
	// collapsed them — search hits came back with the thread's id and status on
	// the message, and the thread's `participants_json` shifted off the end and
	// threw `"undefined" is not valid JSON`.
	const rows = await db
		.select({
			message: prefixedColumns(tediEmailMessages, "message"),
			thread: prefixedColumns(tediEmailThreads, "thread"),
		})
		.from(tediEmailMessages)
		.innerJoin(tediEmailThreads, emailThreadMatch())
		.where(
			and(
				eq(tediEmailMessages.tediId, input.tediId),
				eq(tediEmailMessages.organizationId, input.organizationId),
				or(
					contains(sql`${tediEmailMessages.fromAddr}`),
					contains(sql`${tediEmailMessages.from}`),
					contains(sql`${tediEmailMessages.to}`),
					contains(sql`${tediEmailMessages.cc}`),
					contains(sql`${tediEmailMessages.bcc}`),
					contains(sql`${tediEmailMessages.subject}`),
					contains(sql`${tediEmailMessages.bodyPreview}`),
					contains(sql`${tediEmailMessages.textBody}`),
				)!,
			),
		)
		.orderBy(desc(tediEmailMessages.createdAt))
		.limit(limit);
	return rows.map(({ message, thread }) => ({
		message: normalizeStoredMessage(message),
		thread: normalizeStoredThread(thread),
	}));
}

export class TediEmailTargetNotFoundError extends Error {
	constructor() {
		super("Email message or thread not found");
		this.name = "TediEmailTargetNotFoundError";
	}
}

export async function markTediEmail(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		threadId?: string;
		messageId?: string;
		read?: boolean;
		archived?: boolean;
		spam?: boolean;
	},
): Promise<{ ok: true; threadId: string; unreadCount: number }> {
	const message = input.messageId
		? await getTediEmailMessage(db, {
				messageId: input.messageId,
				tediId: input.tediId,
				organizationId: input.organizationId,
			})
		: null;
	const targetThreadId = input.threadId ?? message?.threadId;
	if (
		!targetThreadId ||
		(input.messageId && (!message || message.threadId !== targetThreadId))
	) {
		throw new TediEmailTargetNotFoundError();
	}
	const [thread] = await db
		.select({ id: tediEmailThreads.id })
		.from(tediEmailThreads)
		.where(
			and(
				eq(tediEmailThreads.id, targetThreadId),
				eq(tediEmailThreads.tediId, input.tediId),
				eq(tediEmailThreads.organizationId, input.organizationId),
			),
		)
		.limit(1);
	if (!thread) {
		throw new TediEmailTargetNotFoundError();
	}

	const messagePatch = {
		...(input.read === true ? { readAt: new Date().toISOString() } : {}),
		...(input.read === false ? { readAt: null } : {}),
		...(input.archived === true
			? { archivedAt: new Date().toISOString() }
			: {}),
		...(input.archived === false ? { archivedAt: null } : {}),
		updatedAt: sql`(CURRENT_TIMESTAMP)`,
	};

	if (input.messageId) {
		await db
			.update(tediEmailMessages)
			.set(messagePatch)
			.where(
				and(
					eq(tediEmailMessages.id, input.messageId),
					eq(tediEmailMessages.threadId, targetThreadId),
					eq(tediEmailMessages.tediId, input.tediId),
					eq(tediEmailMessages.organizationId, input.organizationId),
				),
			);
	} else if (input.threadId) {
		await db
			.update(tediEmailMessages)
			.set(messagePatch)
			.where(
				and(
					eq(tediEmailMessages.threadId, input.threadId),
					eq(tediEmailMessages.tediId, input.tediId),
					eq(tediEmailMessages.organizationId, input.organizationId),
				),
			);
	}

	const threadStatus =
		input.spam === true
			? ("spam" as const)
			: input.archived === true
				? ("archived" as const)
				: input.archived === false || input.spam === false
					? ("open" as const)
					: undefined;
	const threadPatch = {
		...(threadStatus ? { status: threadStatus } : {}),
		updatedAt: sql`(CURRENT_TIMESTAMP)`,
	};
	if (Object.keys(threadPatch).length > 1) {
		await db
			.update(tediEmailThreads)
			.set(threadPatch)
			.where(
				and(
					eq(tediEmailThreads.id, targetThreadId),
					eq(tediEmailThreads.tediId, input.tediId),
					eq(tediEmailThreads.organizationId, input.organizationId),
				),
			);
	}

	const unreadCount = await recalcUnreadCount(db, targetThreadId, input);
	await recordTediEmailEvent(db, {
		tediId: input.tediId,
		organizationId: input.organizationId,
		threadId: targetThreadId,
		messageId: input.messageId,
		eventType: "marked",
		provider: "tedix",
		payload: toJsonRecord({
			read: input.read,
			archived: input.archived,
			spam: input.spam,
		}),
	});

	return { ok: true, threadId: targetThreadId, unreadCount };
}
