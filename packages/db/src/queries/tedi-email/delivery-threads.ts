import { and, desc, eq, getColumns } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type {
	TediEmailSenderTrust,
	TediEmailThread,
} from "../../schema/tedi-email";
import { newestEmailMessageOrder } from "./messages";
import {
	type NormalizedTediEmailThread,
	normalizeEmailSubject,
	type TediEmailRecipientInput,
} from "./recipients";
import { emailThreadMatch } from "./search-and-mark";
import {
	normalizeStoredThread,
	unique,
	uniqueRecipients,
} from "./storage-normalization";
import { anyIds } from "../../core-store/pg-sql";
import {
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema-pg/tables/tedi-email";

/**
 * In-Reply-To, References and the subject are all written by the sender, so
 * the lookup is scoped to threads of the sender's own trust: a stranger can
 * name a verified correspondent's thread and still never land in it.
 */
export async function findThreadForInbound(
	db: DbQueryClient,
	input: {
		tediId: string;
		organizationId: string;
		subject: string;
		senderTrust: TediEmailSenderTrust;
		inReplyTo?: string | null;
		references?: string[] | null;
	},
): Promise<TediEmailThread | null> {
	const referenceIds = unique([
		input.inReplyTo ?? undefined,
		...(input.references ?? []),
	]).filter(Boolean);
	if (referenceIds.length > 0) {
		const [match] = await db
			.select(getColumns(tediEmailThreads))
			.from(tediEmailMessages)
			.innerJoin(tediEmailThreads, emailThreadMatch())
			.where(
				and(
					eq(tediEmailMessages.organizationId, input.organizationId),
					eq(tediEmailMessages.tediId, input.tediId),
					eq(tediEmailThreads.senderTrust, input.senderTrust),
					anyIds(tediEmailMessages.messageIdHeader, referenceIds),
				),
			)
			.orderBy(newestEmailMessageOrder(tediEmailMessages))
			.limit(1);
		if (match) return match;
	}

	const subjectNorm = normalizeEmailSubject(input.subject);
	const rows = await db
		.select()
		.from(tediEmailThreads)
		.where(
			and(
				eq(tediEmailThreads.organizationId, input.organizationId),
				eq(tediEmailThreads.tediId, input.tediId),
				eq(tediEmailThreads.subjectNorm, subjectNorm),
				eq(tediEmailThreads.senderTrust, input.senderTrust),
				eq(tediEmailThreads.status, "open"),
			),
		)
		.orderBy(desc(tediEmailThreads.lastMessageAt))
		.limit(1);
	return rows[0] ?? null;
}

interface NewThread {
	tediId: string;
	organizationId: string;
	subject: string;
	participants: TediEmailRecipientInput[];
	lastMessageAt: string;
	unreadCount?: number;
	senderTrust?: TediEmailSenderTrust;
}

export async function createThread(
	db: DbQueryClient,
	input: NewThread,
): Promise<NormalizedTediEmailThread> {
	const rows = await insertThread(db, input);
	return normalizeStoredThread(rows[0]!);
}

/** The unexecuted insert, so a caller can put it in a batch. */
export function insertThread(
	db: DbQueryClient,
	input: NewThread & { id?: string },
) {
	return db
		.insert(tediEmailThreads)
		.values({
			id: input.id ?? crypto.randomUUID(),
			organizationId: input.organizationId,
			tediId: input.tediId,
			subjectNorm: normalizeEmailSubject(input.subject),
			participants: uniqueRecipients(input.participants),
			lastMessageAt: input.lastMessageAt,
			status: "open",
			labels: [],
			unreadCount: input.unreadCount ?? 0,
			senderTrust: input.senderTrust ?? "trusted",
		})
		.returning();
}
