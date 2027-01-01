import { and, desc, eq, exists, gt, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../query-client";
import { osGadgets } from "../schema-pg/tables/os-apps";
import {
	osReviewBatches,
	osReviewFeedback,
	osShareLinks,
	osShareSessions,
	osWorkspaces,
} from "../schema-pg/tables/workspaces";
import type {
	OsReviewBatchRow,
	OsReviewFeedbackRow,
} from "../schema/os-shares";

function reviewLinkTables() {
	const l = alias(osShareLinks, "l");
	const g = alias(osGadgets, "g");
	const linkedGadget = and(
		eq(g.id, l.resourceId),
		eq(g.organizationId, l.organizationId),
	);
	/** A live `use` link to a gadget whose role policy still allows use. */
	const usableGadgetLink = (now: string, guestComments: boolean) =>
		and(
			eq(l.resourceType, "gadget"),
			guestComments
				? and(
						eq(l.role, "viewer"),
						eq(l.access, "anyone_with_link"),
						isNull(l.policyMaxRole),
					)
				: and(
						eq(l.role, "use"),
						or(isNull(l.policyMaxRole), eq(l.policyMaxRole, "use")),
					),
			isNull(l.revokedAt),
			isNull(l.disabledAt),
			or(isNull(l.expiresAt), gt(l.expiresAt, now)),
		);
	return { l, g, linkedGadget, usableGadgetLink };
}

export async function createOsReviewBatch(
	db: DbQueryClient,
	row: typeof osReviewBatches.$inferInsert,
	now: string,
	guestComments = false,
) {
	const { l, g, linkedGadget, usableGadgetLink } = reviewLinkTables();
	// l.id and g.id are primary keys: the join yields at most the one row the
	// former EXISTS checked for.
	const [batch] = await db
		.insert(osReviewBatches)
		.select(
			db
				.select({
					id: sql<string>`${row.id}`.as("id"),
					organizationId: sql<string>`${row.organizationId}`.as(
						"organization_id",
					),
					shareLinkId: sql<string>`${row.shareLinkId}`.as("share_link_id"),
					sourceOutputId: sql<string>`${row.sourceOutputId}`.as(
						"source_output_id",
					),
					sourceRevisionId: sql<string>`${row.sourceRevisionId}`.as(
						"source_revision_id",
					),
					title: sql<string>`${row.title}`.as("title"),
					cards: sql<string>`${row.cards}`.as("cards"),
					accessEnvelope: sql<string>`${row.accessEnvelope}`.as(
						"access_envelope",
					),
					createdById: sql<string>`${row.createdById}`.as("created_by_id"),
					createdAt: sql<string>`${row.createdAt}`.as("created_at"),
				})
				.from(l)
				.innerJoin(g, linkedGadget)
				.where(
					and(
						eq(l.id, row.shareLinkId),
						eq(l.organizationId, row.organizationId),
						sql`${l.createdByKind}='user'`,
						eq(l.createdById, row.createdById),
						usableGadgetLink(now, guestComments),
						sql`${g.status}='active'`,
					),
				),
		)
		.onConflictDoNothing()
		.returning();
	return batch;
}
/** A link's current review round: its newest batch. Older rounds stay stored. */
export async function getOsReviewBatch(
	db: DbQueryClient,
	organizationId: string,
	shareLinkId: string,
	batchId?: string,
): Promise<OsReviewBatchRow | undefined> {
	const [row] = await db
		.select()
		.from(osReviewBatches)
		.where(
			and(
				eq(osReviewBatches.organizationId, organizationId),
				eq(osReviewBatches.shareLinkId, shareLinkId),
				batchId ? eq(osReviewBatches.id, batchId) : undefined,
			),
		)
		.orderBy(desc(osReviewBatches.createdAt), desc(osReviewBatches.id))
		.limit(1);
	return row;
}
/** Every round on a link, newest first, without card payloads. */
export async function listOsReviewBatchRounds(
	db: DbQueryClient,
	organizationId: string,
	shareLinkId: string,
) {
	return db
		.select({
			id: osReviewBatches.id,
			title: osReviewBatches.title,
			createdAt: osReviewBatches.createdAt,
		})
		.from(osReviewBatches)
		.where(
			and(
				eq(osReviewBatches.organizationId, organizationId),
				eq(osReviewBatches.shareLinkId, shareLinkId),
			),
		)
		.orderBy(desc(osReviewBatches.createdAt), desc(osReviewBatches.id))
		.limit(50);
}
/**
 * The newest batch bound to an active, review-only share link of this gadget.
 * Workspace members review the same batch recipients see; the share link is
 * the binding, so revoking or expiring it closes the review in both places.
 */
export async function getActiveOsReviewBatchForGadget(
	db: DbQueryClient,
	p: { organizationId: string; gadgetId: string; now: string },
): Promise<OsReviewBatchRow | undefined> {
	const { usableGadgetLink } = reviewLinkTables();
	const [row] = await db
		.select()
		.from(osReviewBatches)
		.where(
			and(
				eq(osReviewBatches.organizationId, p.organizationId),
				sql`exists(select 1 from ${osShareLinks} l where l.id=${osReviewBatches.shareLinkId} and l.organization_id=${p.organizationId} and l.resource_id=${p.gadgetId} and (
					${usableGadgetLink(p.now, true)} or ${usableGadgetLink(p.now, false)}
				))`,
			),
		)
		.orderBy(desc(osReviewBatches.createdAt), desc(osReviewBatches.id))
		.limit(1);
	return row;
}
export async function listOsReviewFeedback(
	db: DbQueryClient,
	organizationId: string,
	batchId: string,
	reviewerId?: string,
) {
	return db
		.select()
		.from(osReviewFeedback)
		.where(
			and(
				eq(osReviewFeedback.organizationId, organizationId),
				eq(osReviewFeedback.batchId, batchId),
				reviewerId ? eq(osReviewFeedback.reviewerId, reviewerId) : undefined,
			),
		)
		.orderBy(desc(osReviewFeedback.updatedAt), desc(osReviewFeedback.id))
		.limit(1000);
}
/**
 * Who is writing: a share recipient proves a live redemption session; a
 * workspace member proves (in the router) workspace access to the bound gadget.
 */
export type OsReviewFeedbackAccess =
	| { kind: "share"; shareId: string; sessionHash: string }
	| { kind: "guest"; shareId: string; sessionHash: string; sessionId: string }
	| { kind: "workspace"; gadgetId: string };
/** Session or gadget, link, tenant, card and gadget liveness are fenced in the write itself. */
export async function saveOsReviewFeedback(
	db: DbQueryClient,
	p: {
		organizationId: string;
		access: OsReviewFeedbackAccess;
		batchId: string;
		cardId: string;
		reviewerId: string;
		expectedRevision: number;
		decision: OsReviewFeedbackRow["decision"];
		editedReply: string;
		reason: string;
		now: string;
	},
) {
	const b = alias(osReviewBatches, "b");
	const latest = alias(osReviewBatches, "latest");
	const { l, g, linkedGadget, usableGadgetLink } = reviewLinkTables();
	const access = p.access;
	const caller =
		access.kind === "workspace"
			? eq(l.resourceId, access.gadgetId)
			: sql`${l.id}=${access.shareId} and exists(select 1 from ${osShareSessions} s where s.share_link_id=${l.id} and s.session_token_hash=${access.sessionHash} and s.revoked_at is null and s.expires_at>${p.now}
				${access.kind === "guest" ? sql`and s.id=${access.sessionId} and not s.preview` : sql``})`;
	const guestLink = usableGadgetLink(p.now, true);
	const memberLink = usableGadgetLink(p.now, false);
	const workspace = alias(osWorkspaces, "w");
	// b.id, l.id and g.id are primary keys, so the join yields at most one row.
	const batchLink = eq(l.id, b.shareLinkId);
	const activeBatch = and(
		eq(b.id, p.batchId),
		eq(b.organizationId, p.organizationId),
		eq(l.organizationId, p.organizationId),
		caller,
		access.kind === "guest"
			? guestLink
			: access.kind === "share"
				? memberLink
				: or(guestLink, memberLink),
		sql`${g.status}='active'`,
		sql`${b.id}=(select latest.id from ${osReviewBatches} latest where latest.share_link_id=${l.id} and latest.organization_id=${p.organizationId} order by ${latest.createdAt} desc, ${latest.id} desc limit 1)`,
		access.kind === "guest"
			? exists(
					db
						.select({ one: sql`1` })
						.from(workspace)
						.where(
							and(
								eq(workspace.id, g.workspaceId),
								eq(workspace.organizationId, l.organizationId),
								eq(workspace.status, "active"),
								or(
									sql`${workspace.visibility} <> 'private'`,
									eq(l.standalone, true),
								),
							),
						),
				)
			: undefined,
		// Table-valued JSON expansion has no builder form; the element shape is
		// a cards array in both stores.
		sql`exists(select 1 from jsonb_array_elements(case when jsonb_typeof(${b.cards}::jsonb)='array' then ${b.cards}::jsonb else '[]'::jsonb end) c where c.value->>'id'=${p.cardId})`,
	);
	const active = exists(
		db
			.select({ one: sql`1` })
			.from(b)
			.innerJoin(l, batchLink)
			.innerJoin(g, linkedGadget)
			.where(activeBatch),
	);
	const values = {
		organizationId: p.organizationId,
		batchId: p.batchId,
		cardId: p.cardId,
		reviewerId: p.reviewerId,
		decision: p.decision,
		editedReply: p.editedReply,
		reason: p.reason,
		updatedAt: p.now,
	};
	if (p.expectedRevision === 0) {
		// INSERT ... SELECT prevents inserting after revocation, unlike a preliminary read.
		const [row] = await db
			.insert(osReviewFeedback)
			.select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						organizationId: sql<string>`${p.organizationId}`.as(
							"organization_id",
						),
						batchId: sql<string>`${p.batchId}`.as("batch_id"),
						cardId: sql<string>`${p.cardId}`.as("card_id"),
						reviewerId: sql<string>`${p.reviewerId}`.as("reviewer_id"),
						revision: sql<number>`1`.as("revision"),
						decision: sql<string>`${p.decision}`.as("decision"),
						editedReply: sql<string>`${p.editedReply}`.as("edited_reply"),
						reason: sql<string>`${p.reason}`.as("reason"),
						updatedAt: sql<string>`${p.now}`.as("updated_at"),
					})
					.from(b)
					.innerJoin(l, batchLink)
					.innerJoin(g, linkedGadget)
					.where(activeBatch),
			)
			.onConflictDoNothing()
			.returning();
		return row;
	}
	const [row] = await db
		.update(osReviewFeedback)
		.set({ ...values, revision: p.expectedRevision + 1 })
		.where(
			and(
				eq(osReviewFeedback.organizationId, p.organizationId),
				eq(osReviewFeedback.batchId, p.batchId),
				eq(osReviewFeedback.cardId, p.cardId),
				eq(osReviewFeedback.reviewerId, p.reviewerId),
				eq(osReviewFeedback.revision, p.expectedRevision),
				active,
			),
		)
		.returning();
	return row;
}
