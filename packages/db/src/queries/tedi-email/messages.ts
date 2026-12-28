/**
 * Tedi Email Query Helpers
 */

import { and, desc, eq, gte, sql, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { TediEmailAttachment } from "../../schema/tedi-email";
import { prefixedColumns } from "../../utils/select";
import type { NormalizedTediEmailMessage } from "./recipients";
import { normalizeStoredMessage } from "./storage-normalization";
import {
	tediEmailAttachments,
	tediEmailMessages,
} from "../../schema-pg/tables/tedi-email";

export function newestEmailMessageOrder(message: {
	receivedAt: SQLWrapper;
	sentAt: SQLWrapper;
	createdAt: SQLWrapper;
	id: SQLWrapper;
}) {
	// Legacy rows can lack a delivery timestamp. Their creation time is UTC.
	return sql`COALESCE(
		${message.receivedAt}::timestamptz,
		${message.sentAt}::timestamptz,
		${message.createdAt}::timestamp AT TIME ZONE 'UTC'
	) DESC NULLS LAST, ${message.createdAt} DESC NULLS LAST, ${desc(message.id)}`;
}

export async function getTediEmailAttachment(
	db: DbClient,
	input: { attachmentId: string; tediId: string; organizationId: string },
): Promise<{
	attachment: TediEmailAttachment;
	message: NormalizedTediEmailMessage;
} | null> {
	// Attachments and messages both have `id` and `created_at`;
	// the prefixes keep both in a batch result.
	const rows = await db
		.select({
			attachment: prefixedColumns(tediEmailAttachments, "attachment"),
			message: prefixedColumns(tediEmailMessages, "message"),
		})
		.from(tediEmailAttachments)
		.innerJoin(
			tediEmailMessages,
			eq(tediEmailAttachments.messageId, tediEmailMessages.id),
		)
		.where(
			and(
				eq(tediEmailAttachments.id, input.attachmentId),
				eq(tediEmailMessages.tediId, input.tediId),
				eq(tediEmailMessages.organizationId, input.organizationId),
			),
		)
		.limit(1);
	const row = rows[0];
	if (!row) return null;
	return {
		attachment: row.attachment,
		message: normalizeStoredMessage(row.message),
	};
}

export async function getTediEmailMessage(
	db: DbClient,
	input: { messageId: string; tediId: string; organizationId: string },
): Promise<NormalizedTediEmailMessage | null> {
	const rows = await db
		.select()
		.from(tediEmailMessages)
		.where(
			and(
				eq(tediEmailMessages.id, input.messageId),
				eq(tediEmailMessages.tediId, input.tediId),
				eq(tediEmailMessages.organizationId, input.organizationId),
			),
		)
		.limit(1);
	return rows[0] ? normalizeStoredMessage(rows[0]) : null;
}

/** Metadata-only identity for a service-bound dispatch observation. */
export async function getInboundTediEmailMessageIdentity(
	db: DbClient,
	messageId: string,
): Promise<{
	id: string;
	threadId: string;
	tediId: string;
	organizationId: string;
} | null> {
	const rows = await db
		.select({
			id: tediEmailMessages.id,
			threadId: tediEmailMessages.threadId,
			tediId: tediEmailMessages.tediId,
			organizationId: tediEmailMessages.organizationId,
		})
		.from(tediEmailMessages)
		.where(
			and(
				eq(tediEmailMessages.id, messageId),
				eq(tediEmailMessages.direction, "inbound"),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

/** Exact RFC Message-ID match; duplicate mailbox rows are ambiguous. */
export async function findUniqueInboundTediEmailMessageIdentityByHeader(
	db: DbClient,
	input: { tediId: string; messageIdHeader: string },
): Promise<
	| { status: "missing" | "ambiguous" }
	| {
			status: "found";
			message: {
				id: string;
				threadId: string;
				tediId: string;
				organizationId: string;
			};
	  }
> {
	const rows = await db
		.select({
			id: tediEmailMessages.id,
			threadId: tediEmailMessages.threadId,
			tediId: tediEmailMessages.tediId,
			organizationId: tediEmailMessages.organizationId,
		})
		.from(tediEmailMessages)
		.where(
			and(
				eq(tediEmailMessages.tediId, input.tediId),
				eq(tediEmailMessages.messageIdHeader, input.messageIdHeader),
				eq(tediEmailMessages.direction, "inbound"),
			),
		)
		.limit(2);
	if (rows.length === 0) return { status: "missing" };
	if (rows.length > 1) return { status: "ambiguous" };
	return { status: "found", message: rows[0]! };
}

/**
 * Inbound messages received by one tedi since `sinceIso`, excluding allowlisted
 * addresses and `@domain` suffixes for an estimate of untrusted volume.
 */
export async function countRecentInboundTediEmailMessages(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		sinceIso: string;
		excludeFromAddrs?: string[];
	},
): Promise<number> {
	const exclude = [
		...new Set(input.excludeFromAddrs?.map((entry) => entry.toLowerCase())),
	];
	// Bind the entire allowlist as one value.
	const entries = JSON.stringify(exclude);
	const allowedSenders = sql`jsonb_array_elements_text(${entries}::text::jsonb) AS sender(value)`;
	const from = sql`lower(${tediEmailMessages.fromAddr})`;
	// Compare literal suffixes so wildcard characters stay literal.
	const suffix = sql`substr(${from}, length(${from}) - length(sender.value) + 1)`;
	const rows = await db
		.select({ total: sql<number>`count(*)` })
		.from(tediEmailMessages)
		.where(
			and(
				eq(tediEmailMessages.tediId, input.tediId),
				eq(tediEmailMessages.organizationId, input.organizationId),
				eq(tediEmailMessages.direction, "inbound"),
				gte(tediEmailMessages.receivedAt, input.sinceIso),
				exclude.length
					? sql`NOT EXISTS (
						SELECT 1 FROM ${allowedSenders}
						WHERE CASE WHEN substr(sender.value, 1, 1) = '@'
							THEN ${suffix} = sender.value
							ELSE ${from} = sender.value
						END
					)`
					: undefined,
			),
		);
	return Number(rows[0]?.total ?? 0);
}
