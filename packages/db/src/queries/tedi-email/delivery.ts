import { and, eq, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	tediEmailAttachments,
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema-pg/tables/tedi-email";
import type { TediEmailSenderTrust } from "../../schema/tedi-email";
import { toJsonRecord } from "../../utils/json";
import {
	createThread,
	findThreadForInbound,
	insertThread,
} from "./delivery-threads";
import { insertTediEmailEvent, recordTediEmailEvent } from "./events";
import {
	buildEmailPreview,
	type NormalizedTediEmailMessage,
	type NormalizedTediEmailThread,
	normalizeEmailRecipient,
	normalizeEmailRecipients,
	type TediEmailRecipientInput,
} from "./recipients";
import { emailThreadMatch } from "./search-and-mark";
import {
	mergeParticipants,
	normalizeStoredMessage,
	normalizeStoredThread,
	uniqueRecipients,
} from "./storage-normalization";

export async function ingestInboundTediEmail(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		to: TediEmailRecipientInput;
		from: TediEmailRecipientInput;
		cc?: TediEmailRecipientInput[] | null;
		bcc?: TediEmailRecipientInput[] | null;
		replyTo?: TediEmailRecipientInput | null;
		subject: string;
		textBody: string;
		/** The apps/api sender verdict; selects and marks the thread. */
		senderTrust: TediEmailSenderTrust;
		rawR2Key?: string | null;
		htmlR2Key?: string | null;
		rawSize?: number | null;
		spamScore?: number | null;
		attachments?: Array<{
			filename?: string | null;
			contentType?: string | null;
			size?: number | null;
			r2Key?: string | null;
			contentId?: string | null;
			disposition?: string | null;
		}>;
		messageIdHeader?: string | null;
		inReplyTo?: string | null;
		references?: string[] | null;
		receivedAt?: string;
		/** Same value on every retry of one delivery; stores it once. */
		deliveryKey?: string;
	},
): Promise<{
	thread: NormalizedTediEmailThread;
	message: NormalizedTediEmailMessage;
	/** An earlier delivery had already stored this message. */
	duplicate: boolean;
}> {
	const messageId = input.deliveryKey
		? await inboundMessageId(input, input.deliveryKey)
		: crypto.randomUUID();
	if (input.deliveryKey) {
		const stored = await findStoredInbound(db, input, messageId);
		if (stored) return { ...stored, duplicate: true };
	}
	const receivedAt = input.receivedAt ?? new Date().toISOString();
	const from = normalizeEmailRecipient(input.from);
	const to = normalizeEmailRecipient(input.to);
	const cc = normalizeEmailRecipients(input.cc ?? []);
	const bcc = normalizeEmailRecipients(input.bcc ?? []);
	const replyTo = input.replyTo ? normalizeEmailRecipient(input.replyTo) : null;
	const participants = uniqueRecipients([from, to, ...cc]);
	const existing = await findThreadForInbound(db, input);
	const threadId = existing?.id ?? crypto.randomUUID();
	const threadWrite = existing
		? db
				.update(tediEmailThreads)
				.set({
					participants: mergeParticipants(existing.participants, participants),
					lastMessageAt: sql`CASE WHEN ${tediEmailThreads.lastMessageAt} < ${receivedAt} THEN ${receivedAt} ELSE ${tediEmailThreads.lastMessageAt} END`,
					status: "open",
					unreadCount: sql`${tediEmailThreads.unreadCount} + 1`,
					updatedAt: sql`(CURRENT_TIMESTAMP)`,
				})
				.where(
					and(
						eq(tediEmailThreads.id, threadId),
						eq(tediEmailThreads.organizationId, input.organizationId),
						eq(tediEmailThreads.tediId, input.tediId),
					),
				)
				.returning()
		: insertThread(db, {
				id: threadId,
				tediId: input.tediId,
				organizationId: input.organizationId,
				subject: input.subject,
				participants,
				lastMessageAt: receivedAt,
				unreadCount: 1,
				senderTrust: input.senderTrust,
			});

	const messageWrite = db
		.insert(tediEmailMessages)
		.values({
			id: messageId,
			threadId,
			organizationId: input.organizationId,
			tediId: input.tediId,
			direction: "inbound",
			fromAddr: from.email,
			from,
			to: [to],
			cc,
			bcc,
			replyTo,
			subject: input.subject || "(no subject)",
			bodyPreview: buildEmailPreview(input.textBody),
			textBody: input.textBody,
			htmlR2Key: input.htmlR2Key ?? null,
			rawR2Key: input.rawR2Key ?? null,
			messageIdHeader: input.messageIdHeader ?? null,
			inReplyTo: input.inReplyTo ?? null,
			references: input.references ?? [],
			spamScore: input.spamScore ?? null,
			receivedAt,
			status: "received",
		})
		.returning();

	// One batch: a failure leaves no part of the message behind, so the
	// sender's retry starts clean.
	const [threadRows, messageRows] = await db.batch([
		threadWrite,
		messageWrite,
		...(input.attachments ?? []).map((attachment) =>
			db.insert(tediEmailAttachments).values({
				id: crypto.randomUUID(),
				messageId,
				filename: attachment.filename ?? null,
				contentType: attachment.contentType ?? null,
				size: attachment.size ?? null,
				r2Key: attachment.r2Key ?? null,
				contentId: attachment.contentId ?? null,
				disposition: attachment.disposition ?? null,
			}),
		),
		insertTediEmailEvent(db, {
			tediId: input.tediId,
			organizationId: input.organizationId,
			threadId,
			messageId,
			eventType: "inbound_received",
			provider: "cloudflare-email-routing",
			payload: toJsonRecord({
				from,
				to,
				cc,
				bcc,
				replyTo,
				subject: input.subject,
				messageIdHeader: input.messageIdHeader,
				rawSize: input.rawSize,
				spamScore: input.spamScore,
				attachmentCount: input.attachments?.length ?? 0,
				rawR2Key: input.rawR2Key,
				htmlR2Key: input.htmlR2Key,
			}),
		}),
	]);

	return {
		thread: normalizeStoredThread(threadRows[0]!),
		message: normalizeStoredMessage(messageRows[0]!),
		duplicate: false,
	};
}

/** UUID-shaped, so the primary key also stops two concurrent deliveries. */
async function inboundMessageId(
	scope: { organizationId: string; tediId: string },
	deliveryKey: string,
): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			JSON.stringify([scope.organizationId, scope.tediId, deliveryKey]),
		),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function findStoredInbound(
	db: DbClient,
	scope: { organizationId: string; tediId: string },
	messageId: string,
) {
	const [row] = await db
		.select({
			message: getColumns(tediEmailMessages),
			thread: getColumns(tediEmailThreads),
		})
		.from(tediEmailMessages)
		.innerJoin(tediEmailThreads, emailThreadMatch())
		.where(
			and(
				eq(tediEmailMessages.id, messageId),
				eq(tediEmailMessages.organizationId, scope.organizationId),
				eq(tediEmailMessages.tediId, scope.tediId),
			),
		)
		.limit(1);
	return row
		? {
				thread: normalizeStoredThread(row.thread),
				message: normalizeStoredMessage(row.message),
			}
		: null;
}

export async function createOutboundTediEmailMessage(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		threadId?: string | null;
		from: TediEmailRecipientInput;
		to: TediEmailRecipientInput[];
		cc?: TediEmailRecipientInput[] | null;
		bcc?: TediEmailRecipientInput[] | null;
		replyTo?: TediEmailRecipientInput | null;
		subject: string;
		textBody?: string | null;
		htmlR2Key?: string | null;
		rawR2Key?: string | null;
		providerMessageId?: string | null;
		messageIdHeader?: string | null;
		inReplyTo?: string | null;
		references?: string[] | null;
		status: "sent" | "failed";
		sentAt?: string;
	},
): Promise<{
	thread: NormalizedTediEmailThread;
	message: NormalizedTediEmailMessage;
}> {
	const sentAt = input.sentAt ?? new Date().toISOString();
	const from = normalizeEmailRecipient(input.from);
	const to = normalizeEmailRecipients(input.to);
	const cc = normalizeEmailRecipients(input.cc ?? []);
	const bcc = normalizeEmailRecipients(input.bcc ?? []);
	const replyTo = input.replyTo ? normalizeEmailRecipient(input.replyTo) : null;
	let thread = input.threadId
		? await db.query.tediEmailThreads.findFirst({
				where: {
					id: input.threadId,
					tediId: input.tediId,
					organizationId: input.organizationId,
				},
			})
		: undefined;
	if (!thread) {
		thread = await createThread(db, {
			tediId: input.tediId,
			organizationId: input.organizationId,
			subject: input.subject,
			participants: uniqueRecipients([from, ...to, ...cc]),
			lastMessageAt: sentAt,
			unreadCount: 0,
		});
	} else {
		const participants = mergeParticipants(thread.participants, [
			from,
			...to,
			...cc,
		]);
		await db
			.update(tediEmailThreads)
			.set({
				participants,
				lastMessageAt: sentAt,
				updatedAt: sql`(CURRENT_TIMESTAMP)`,
			})
			.where(
				and(
					eq(tediEmailThreads.id, thread.id),
					eq(tediEmailThreads.organizationId, input.organizationId),
					eq(tediEmailThreads.tediId, input.tediId),
				),
			);
		thread = { ...thread, participants, lastMessageAt: sentAt };
	}

	const rows = await db
		.insert(tediEmailMessages)
		.values({
			id: crypto.randomUUID(),
			threadId: thread.id,
			organizationId: input.organizationId,
			tediId: input.tediId,
			direction: "outbound",
			fromAddr: from.email,
			from,
			to,
			cc,
			bcc,
			replyTo,
			subject: input.subject,
			bodyPreview: buildEmailPreview(input.textBody),
			textBody: input.textBody ?? null,
			htmlR2Key: input.htmlR2Key ?? null,
			rawR2Key: input.rawR2Key ?? null,
			messageIdHeader: input.messageIdHeader ?? null,
			inReplyTo: input.inReplyTo ?? null,
			references: input.references ?? [],
			providerMessageId: input.providerMessageId ?? null,
			sentAt,
			readAt: sentAt,
			status: input.status,
		})
		.returning();
	const message = rows[0]!;

	await recordTediEmailEvent(db, {
		tediId: input.tediId,
		organizationId: input.organizationId,
		threadId: thread.id,
		messageId: message.id,
		eventType: input.status === "sent" ? "outbound_sent" : "outbound_failed",
		provider: "cloudflare",
		payload: toJsonRecord({
			from,
			to,
			cc,
			bcc,
			replyTo,
			subject: input.subject,
			providerMessageId: input.providerMessageId,
		}),
	});

	return {
		thread: normalizeStoredThread(thread),
		message: normalizeStoredMessage(message),
	};
}
