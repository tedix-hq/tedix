/** Proposed and filed places for mailed attachments, and per-sender filing. */
import { and, desc, eq, getColumns, isNotNull, isNull, ne } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	tediEmailAttachmentFilings as filings,
	tediEmailAttachments as attachments,
	tediEmailAutoFiling as autoFiling,
	tediEmailMessages as messages,
} from "../../schema-pg/tables/tedi-email";

export type TediEmailFilingRow = typeof filings.$inferSelect;

type Mailbox = { tediId: string; organizationId: string };

/** Received attachments of one thread or message, with their sender. */
export async function listFilableAttachments(
	db: DbClient,
	scope: Mailbox & ({ threadId: string } | { messageId: string }),
) {
	return db
		.select({
			id: attachments.id,
			messageId: attachments.messageId,
			filename: attachments.filename,
			contentType: attachments.contentType,
			size: attachments.size,
			r2Key: attachments.r2Key,
			contentId: attachments.contentId,
			disposition: attachments.disposition,
			sender: messages.fromAddr,
			subject: messages.subject,
			receivedAt: messages.receivedAt,
		})
		.from(attachments)
		.innerJoin(messages, eq(messages.id, attachments.messageId))
		.where(
			and(
				eq(messages.organizationId, scope.organizationId),
				eq(messages.tediId, scope.tediId),
				eq(messages.direction, "inbound"),
				"threadId" in scope
					? eq(messages.threadId, scope.threadId)
					: eq(messages.id, scope.messageId),
			),
		)
		.orderBy(messages.receivedAt, attachments.filename, attachments.id);
}

export async function listAttachmentFilings(
	db: DbClient,
	scope: Mailbox & { messageIds: string[] },
): Promise<TediEmailFilingRow[]> {
	if (scope.messageIds.length === 0) return [];
	const rows = await Promise.all(
		scope.messageIds.map((messageId) =>
			db
				.select(getColumns(filings))
				.from(filings)
				.where(
					and(
						eq(filings.organizationId, scope.organizationId),
						eq(filings.tediId, scope.tediId),
						eq(filings.messageId, messageId),
					),
				),
		),
	);
	return rows.flat();
}

/** The place this sender's mail was last filed; a correction outranks a plain yes. */
export async function findSenderFilingPlace(
	db: DbClient,
	scope: Mailbox & { sender: string; excludeMessageId?: string },
) {
	const [row] = await db
		.select({
			messageId: filings.messageId,
			workspaceId: filings.workspaceId,
			folderPath: filings.folderPath,
			corrected: filings.corrected,
		})
		.from(filings)
		.where(
			and(
				eq(filings.organizationId, scope.organizationId),
				eq(filings.tediId, scope.tediId),
				eq(filings.sender, scope.sender),
				isNotNull(filings.filedAt),
				scope.excludeMessageId
					? ne(filings.messageId, scope.excludeMessageId)
					: undefined,
			),
		)
		.orderBy(desc(filings.corrected), desc(filings.filedAt))
		.limit(1);
	return row ?? null;
}

/** Store or refresh a proposal. A filed row is never overwritten. */
export async function saveFilingProposal(
	db: DbClient,
	row: Omit<
		typeof filings.$inferInsert,
		"outputId" | "corrected" | "filedBy" | "filedAt"
	>,
) {
	await db
		.insert(filings)
		.values(row)
		.onConflictDoUpdate({
			target: filings.attachmentId,
			set: {
				workspaceId: row.workspaceId,
				folderPath: row.folderPath ?? null,
				fileName: row.fileName,
				reason: row.reason,
			},
			setWhere: isNull(filings.outputId),
		});
}

/**
 * Take the one yes an attachment can get, before any file is written. Returns
 * false when someone else already filed it.
 */
export async function claimFiling(
	db: DbClient,
	row: Mailbox & {
		attachmentId: string;
		messageId: string;
		sender: string;
		workspaceId: string;
		folderPath: string | null;
		fileName: string;
		reason: string;
		outputId: string;
		corrected: boolean;
		filedBy: string;
		filedAt: string;
	},
): Promise<boolean> {
	const { attachmentId, ...set } = row;
	const claimed = await db
		.insert(filings)
		.values({ attachmentId, ...set })
		.onConflictDoUpdate({
			target: filings.attachmentId,
			set,
			setWhere: isNull(filings.outputId),
		})
		.returning({ attachmentId: filings.attachmentId });
	return claimed.length > 0;
}

export async function releaseFiling(
	db: DbClient,
	scope: Mailbox & { attachmentId: string; outputId: string },
) {
	await db
		.update(filings)
		.set({ outputId: null, filedBy: null, filedAt: null, corrected: false })
		.where(
			and(
				eq(filings.organizationId, scope.organizationId),
				eq(filings.tediId, scope.tediId),
				eq(filings.attachmentId, scope.attachmentId),
				eq(filings.outputId, scope.outputId),
			),
		);
}

export async function findSenderAutoFiling(
	db: DbClient,
	scope: Mailbox & { sender: string },
) {
	const [row] = await db
		.select(getColumns(autoFiling))
		.from(autoFiling)
		.where(
			and(
				eq(autoFiling.organizationId, scope.organizationId),
				eq(autoFiling.tediId, scope.tediId),
				eq(autoFiling.sender, scope.sender),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function setSenderAutoFiling(
	db: DbClient,
	input: Mailbox & { sender: string; enabledBy: string | null },
) {
	const { enabledBy } = input;
	if (!enabledBy) {
		await db
			.delete(autoFiling)
			.where(
				and(
					eq(autoFiling.organizationId, input.organizationId),
					eq(autoFiling.tediId, input.tediId),
					eq(autoFiling.sender, input.sender),
				),
			);
		return;
	}
	const enabledAt = new Date().toISOString();
	await db
		.insert(autoFiling)
		.values({ ...input, enabledBy, enabledAt })
		.onConflictDoUpdate({
			target: [autoFiling.tediId, autoFiling.sender],
			set: { enabledBy, enabledAt },
		});
}
