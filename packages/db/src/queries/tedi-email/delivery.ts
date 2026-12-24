import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	tediEmailAttachments,
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema-pg/core";
import type { TediEmailSenderTrust } from "../../schema/tedi-email";
import { toJsonRecord } from "../../utils/json";
import { createThread, findThreadForInbound } from "./delivery-threads";
import { recordTediEmailEvent } from "./events";
import {
	buildEmailPreview,
	type NormalizedTediEmailMessage,
	type NormalizedTediEmailThread,
	normalizeEmailRecipient,
	normalizeEmailRecipients,
	type TediEmailRecipientInput,
} from "./recipients";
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
	},
): Promise<{
	thread: NormalizedTediEmailThread;
	message: NormalizedTediEmailMessage;
}> {
	const receivedAt = input.receivedAt ?? new Date().toISOString();
	const from = normalizeEmailRecipient(input.from);
	const to = normalizeEmailRecipient(input.to);
	const cc = normalizeEmailRecipients(input.cc ?? []);
	const bcc = normalizeEmailRecipients(input.bcc ?? []);
	const replyTo = input.replyTo ? normalizeEmailRecipient(input.replyTo) : null;
	const participants = uniqueRecipients([from, to, ...cc]);
	let thread = await findThreadForInbound(db, input);
	if (!thread) {
		thread = await createThread(db, {
			tediId: input.tediId,
			organizationId: input.organizationId,
			subject: input.subject,
			participants,
			lastMessageAt: receivedAt,
			unreadCount: 1,
			senderTrust: input.senderTrust,
		});
	} else {
		const updated = await db
			.update(tediEmailThreads)
			.set({
				participants: mergeParticipants(thread.participants, participants),
				lastMessageAt: sql`CASE WHEN ${tediEmailThreads.lastMessageAt} < ${receivedAt} THEN ${receivedAt} ELSE ${tediEmailThreads.lastMessageAt} END`,
				status: "open",
				unreadCount: sql`${tediEmailThreads.unreadCount} + 1`,
				updatedAt: sql`(CURRENT_TIMESTAMP)`,
			})
			.where(
				and(
					eq(tediEmailThreads.id, thread.id),
					eq(tediEmailThreads.organizationId, input.organizationId),
					eq(tediEmailThreads.tediId, input.tediId),
				),
			)
			.returning();
		thread = updated[0]!;
	}

	const rows = await db
		.insert(tediEmailMessages)
		.values({
			id: crypto.randomUUID(),
			threadId: thread.id,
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
	const message = rows[0]!;

	for (const attachment of input.attachments ?? []) {
		await db.insert(tediEmailAttachments).values({
			id: crypto.randomUUID(),
			messageId: message.id,
			filename: attachment.filename ?? null,
			contentType: attachment.contentType ?? null,
			size: attachment.size ?? null,
			r2Key: attachment.r2Key ?? null,
			contentId: attachment.contentId ?? null,
			disposition: attachment.disposition ?? null,
		});
	}

	await recordTediEmailEvent(db, {
		tediId: input.tediId,
		organizationId: input.organizationId,
		threadId: thread.id,
		messageId: message.id,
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
	});

	return {
		thread: normalizeStoredThread(thread),
		message: normalizeStoredMessage(message),
	};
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
