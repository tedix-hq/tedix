import { jsonRead } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import {
	workInteractionCardRevisions,
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import { and, desc, eq, exists, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workInteractionStoredColumns } from "../../schema/work-interactions";
import { chunkForBoundParams } from "../../utils/batch";
import { selectedStoredColumns } from "./factory-state";

/** How many of a card's latest revisions one history read covers. */
const CARD_REVISION_WINDOW = 100;

export async function listCardRevisions(
	db: DbQueryClient,
	orgId: string,
	requestId: string,
	beforeRevision?: number,
) {
	const revisions = workInteractionCardRevisions;
	return (
		await db
			.select()
			.from(revisions)
			.where(
				and(
					eq(revisions.orgId, orgId),
					eq(revisions.requestId, requestId),
					beforeRevision
						? sql`${revisions.revision}<${beforeRevision}`
						: undefined,
				),
			)
			.orderBy(desc(revisions.revision))
			.limit(CARD_REVISION_WINDOW)
	).reverse();
}

/** The given cards with a restore among the revisions `listCardRevisions` returns. */
export async function listRestoredCardIds(
	db: DbQueryClient,
	orgId: string,
	requestIds: readonly string[],
): Promise<string[]> {
	const revisions = workInteractionCardRevisions;
	const restored: string[] = [];
	for (const ids of chunkForBoundParams([...requestIds], 90)) {
		const recent = db
			.select({ cause: revisions.cause })
			.from(revisions)
			.where(
				and(
					eq(revisions.orgId, orgId),
					eq(revisions.requestId, workInteractions.id),
				),
			)
			.orderBy(desc(revisions.revision))
			.limit(CARD_REVISION_WINDOW)
			.as("recent_revisions");
		const rows = await db
			.select({ id: workInteractions.id })
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, orgId),
					inArray(workInteractions.id, ids),
					exists(
						db
							.select({ cause: recent.cause })
							.from(recent)
							.where(eq(recent.cause, "restore")),
					),
				),
			);
		restored.push(...rows.map((row) => row.id));
	}
	return restored;
}

export async function getCardRevision(
	db: DbQueryClient,
	orgId: string,
	requestId: string,
	revision: number,
) {
	const revisions = workInteractionCardRevisions;
	return (
		(
			await db
				.select()
				.from(revisions)
				.where(
					and(
						eq(revisions.orgId, orgId),
						eq(revisions.requestId, requestId),
						eq(revisions.revision, revision),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

export async function latestCardChangeRequest(
	db: DbQueryClient,
	orgId: string,
	requestId: string,
) {
	const [response] = await db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, orgId),
				eq(workInteractionResponses.interactionId, requestId),
				sql`${jsonRead(workInteractionResponses.metadata, ["cardAction"])}='ask_changes'`,
			),
		)
		.orderBy(
			desc(workInteractionResponses.resolvedRequestVersion),
			desc(workInteractionResponses.respondedAt),
			desc(workInteractionResponses.id),
		)
		.limit(1);
	return response ?? null;
}

export async function cardChangeHasRevision(
	db: DbQueryClient,
	orgId: string,
	requestId: string,
	responseId: string,
) {
	const revisions = workInteractionCardRevisions;
	const [row] = await db
		.select({ id: revisions.id })
		.from(revisions)
		.where(
			and(
				eq(revisions.orgId, orgId),
				eq(revisions.requestId, requestId),
				eq(revisions.responseId, responseId),
			),
		)
		.limit(1);
	return Boolean(row);
}

/** Recipient-scoped, immutable policy receipts for the Feed; no pending decision is executed by a read. */
export async function listHandledInternalDecisionCards(
	db: DbQueryClient,
	p: { orgId: string; recipientId: string; projectId?: string; limit: number },
) {
	const project = sql<
		string | null
	>`coalesce(${workInteractions.projectId}, (SELECT ${workItems.projectId} FROM ${workItems} WHERE ${workItems.orgId}=${workInteractions.orgId} AND ${workItems.id}=${workInteractions.workItemId}))`;
	return db
		.select({
			...selectedStoredColumns(workInteractions, workInteractionStoredColumns),
			projectId: project.as("project_id"),
		})
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.targetId, p.recipientId),
				eq(workInteractions.status, "cancelled"),
				p.projectId ? eq(project, p.projectId) : undefined,
				sql`${jsonRead(workInteractions.metadata, ["curation", "internalTask", "taskId"])} IS NOT NULL`,
				sql`${jsonRead(workInteractions.metadata, ["curation", "revision"], "number")} = ${jsonRead(workInteractions.metadata, ["cardRevision"], "number")}`,
			),
		)
		.orderBy(desc(workInteractions.cancelledAt), desc(workInteractions.id))
		.limit(Math.min(Math.max(p.limit, 1), 100));
}
