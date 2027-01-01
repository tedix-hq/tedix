import { and, asc, eq, exists, gt, isNull, or, sql } from "drizzle-orm";
import { anyIds } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import {
	osReviewBatches,
	osReviewFeedback,
	osShareLinkInvitees,
	osShareLinks,
	osShareSessions,
} from "../schema-pg/tables/workspaces";

/**
 * A named client's answers on a client share are kept as review feedback. Each
 * shared file has one round bound to the link and to the exact version the
 * link shows; the client's answer is the round's single point.
 */
const CLIENT_POINT = "file";
const NO_SOURCES = JSON.stringify({ sources: [] });

type File = {
	organizationId: string;
	shareLinkId: string;
	outputId: string;
	revisionId: string;
};

const fileRound = (file: File) =>
	and(
		eq(osReviewBatches.organizationId, file.organizationId),
		eq(osReviewBatches.shareLinkId, file.shareLinkId),
		eq(osReviewBatches.sourceOutputId, file.outputId),
		eq(osReviewBatches.sourceRevisionId, file.revisionId),
	);

/** The first round made for the file; two racing first answers settle on it. */
async function roundId(db: DbQueryClient, file: File) {
	const [row] = await db
		.select({ id: osReviewBatches.id })
		.from(osReviewBatches)
		.where(fileRound(file))
		.orderBy(asc(osReviewBatches.createdAt), asc(osReviewBatches.id))
		.limit(1);
	return row?.id;
}

/**
 * Save the client's comment or approval. The link, the client's place on its
 * invite list and their own verified session are checked in the write itself,
 * so nothing is saved after access was revoked.
 */
export async function saveOsClientShareResponse(
	db: DbQueryClient,
	p: File & {
		title: string;
		createdById: string;
		email: string;
		sessionHash: string;
		expectedRevision: number;
		approved: boolean;
		comment: string;
		now: string;
	},
) {
	const live = exists(
		db
			.select({ one: sql`1` })
			.from(osShareLinks)
			.innerJoin(
				osShareSessions,
				eq(osShareSessions.shareLinkId, osShareLinks.id),
			)
			.innerJoin(
				osShareLinkInvitees,
				and(
					eq(osShareLinkInvitees.shareLinkId, osShareLinks.id),
					eq(osShareLinkInvitees.email, osShareSessions.verifiedEmail),
				),
			)
			.where(
				and(
					eq(osShareLinks.id, p.shareLinkId),
					eq(osShareLinks.organizationId, p.organizationId),
					eq(osShareLinks.resourceType, "selection"),
					isNull(osShareLinks.revokedAt),
					isNull(osShareLinks.disabledAt),
					or(isNull(osShareLinks.expiresAt), gt(osShareLinks.expiresAt, p.now)),
					eq(osShareSessions.sessionTokenHash, p.sessionHash),
					eq(osShareSessions.verifiedEmail, p.email),
					isNull(osShareSessions.revokedAt),
					gt(osShareSessions.expiresAt, p.now),
					sql`not ${osShareSessions.preview}`,
				),
			),
	);
	let batchId = await roundId(db, p);
	if (!batchId) {
		await db.insert(osReviewBatches).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					organizationId: sql<string>`${p.organizationId}`.as(
						"organization_id",
					),
					shareLinkId: sql<string>`${p.shareLinkId}`.as("share_link_id"),
					sourceOutputId: sql<string>`${p.outputId}`.as("source_output_id"),
					sourceRevisionId: sql<string>`${p.revisionId}`.as(
						"source_revision_id",
					),
					title: sql<string>`${p.title}`.as("title"),
					cards: sql<string>`'[]'`.as("cards"),
					accessEnvelope: sql<string>`${NO_SOURCES}`.as("access_envelope"),
					createdById: sql<string>`${p.createdById}`.as("created_by_id"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
				})
				.from(osShareLinks)
				.where(and(eq(osShareLinks.id, p.shareLinkId), live)),
		);
		batchId = await roundId(db, p);
		if (!batchId) return undefined;
	}
	const reviewerId = `client:${p.email}`;
	const decision = p.approved ? "ready" : "needs_checking";
	if (p.expectedRevision === 0) {
		const [row] = await db
			.insert(osReviewFeedback)
			.select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						organizationId: sql<string>`${p.organizationId}`.as(
							"organization_id",
						),
						batchId: sql<string>`${batchId}`.as("batch_id"),
						cardId: sql<string>`${CLIENT_POINT}`.as("card_id"),
						reviewerId: sql<string>`${reviewerId}`.as("reviewer_id"),
						revision: sql<number>`1`.as("revision"),
						decision: sql<string>`${decision}`.as("decision"),
						editedReply: sql<string>`''`.as("edited_reply"),
						reason: sql<string>`${p.comment}`.as("reason"),
						updatedAt: sql<string>`${p.now}`.as("updated_at"),
					})
					.from(osShareLinks)
					.where(and(eq(osShareLinks.id, p.shareLinkId), live)),
			)
			.onConflictDoNothing()
			.returning();
		return row;
	}
	const [row] = await db
		.update(osReviewFeedback)
		.set({
			decision,
			reason: p.comment,
			updatedAt: p.now,
			revision: p.expectedRevision + 1,
		})
		.where(
			and(
				eq(osReviewFeedback.organizationId, p.organizationId),
				eq(osReviewFeedback.batchId, batchId),
				eq(osReviewFeedback.cardId, CLIENT_POINT),
				eq(osReviewFeedback.reviewerId, reviewerId),
				eq(osReviewFeedback.revision, p.expectedRevision),
				live,
			),
		)
		.returning();
	return row;
}

/** Client answers on named links or on one file shared from its workspace. */
export async function listOsClientShareResponses(
	db: DbQueryClient,
	p: { organizationId: string } & (
		| { shareLinkIds: string[]; email?: string }
		| { workspaceId: string; outputId: string }
	),
) {
	if ("shareLinkIds" in p && p.shareLinkIds.length === 0) return [];
	const email = "email" in p ? p.email : undefined;
	const selection =
		"shareLinkIds" in p
			? anyIds(osReviewBatches.shareLinkId, p.shareLinkIds)
			: and(
					eq(osReviewBatches.sourceOutputId, p.outputId),
					exists(
						db
							.select({ one: sql`1` })
							.from(osShareLinks)
							.where(
								and(
									eq(osShareLinks.id, osReviewBatches.shareLinkId),
									eq(osShareLinks.organizationId, p.organizationId),
									eq(osShareLinks.resourceType, "selection"),
									eq(osShareLinks.resourceId, p.workspaceId),
								),
							),
					),
				);
	const rows = await db
		.select({
			shareLinkId: osReviewBatches.shareLinkId,
			outputId: osReviewBatches.sourceOutputId,
			revisionId: osReviewBatches.sourceRevisionId,
			reviewerId: osReviewFeedback.reviewerId,
			decision: osReviewFeedback.decision,
			comment: osReviewFeedback.reason,
			revision: osReviewFeedback.revision,
			updatedAt: osReviewFeedback.updatedAt,
		})
		.from(osReviewFeedback)
		.innerJoin(
			osReviewBatches,
			eq(osReviewBatches.id, osReviewFeedback.batchId),
		)
		.where(
			and(
				eq(osReviewFeedback.organizationId, p.organizationId),
				eq(osReviewBatches.organizationId, p.organizationId),
				selection,
				eq(osReviewFeedback.cardId, CLIENT_POINT),
				email
					? eq(osReviewFeedback.reviewerId, `client:${email}`)
					: sql`${osReviewFeedback.reviewerId} like 'client:%'`,
			),
		)
		.orderBy(asc(osReviewFeedback.updatedAt), asc(osReviewFeedback.id));
	return rows.map(({ reviewerId, decision, ...row }) => ({
		...row,
		email: reviewerId.slice("client:".length),
		approved: decision === "ready",
	}));
}
