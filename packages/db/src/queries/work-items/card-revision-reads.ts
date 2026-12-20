import { and, desc, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workInteractionCardRevisions as revisionsTable,
	workInteractions as interactionsTable,
	workInteractionStoredColumns,
	workInteractionResponses as responsesTable,
} from "../../schema/work-interactions";
import { workItems as workItemsTable } from "../../schema/work-items";
import { selectedStoredColumns } from "./factory-state";

export async function listCardRevisions(
	db: DbQueryClient,
	orgId: string,
	requestId: string,
	beforeRevision?: number,
) {
	const revisions = coreTable(db, revisionsTable);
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
			.limit(100)
	).reverse();
}

export async function getCardRevision(
	db: DbQueryClient,
	orgId: string,
	requestId: string,
	revision: number,
) {
	const revisions = coreTable(db, revisionsTable);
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
	const workInteractionResponses = coreTable(db, responsesTable);
	const [response] = await db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, orgId),
				eq(workInteractionResponses.interactionId, requestId),
				sql`${jsonRead(db, workInteractionResponses.metadata, ["cardAction"])}='ask_changes'`,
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
	const revisions = coreTable(db, revisionsTable);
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
	const workInteractions = coreTable(db, interactionsTable);
	const workItems = coreTable(db, workItemsTable);
	const project = sql<
		string | null
	>`coalesce(${workInteractions.projectId}, (SELECT ${workItems.projectId} FROM ${workItems} WHERE ${workItems.orgId}=${workInteractions.orgId} AND ${workItems.id}=${workInteractions.workItemId}))`;
	return db
		.select({
			...selectedStoredColumns(
				db,
				interactionsTable,
				workInteractionStoredColumns,
			),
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
				sql`${jsonRead(db, workInteractions.metadata, ["curation", "internalTask", "taskId"])} IS NOT NULL`,
				sql`${jsonRead(db, workInteractions.metadata, ["curation", "revision"], "number")} = ${jsonRead(db, workInteractions.metadata, ["cardRevision"], "number")}`,
			),
		)
		.orderBy(desc(workInteractions.cancelledAt), desc(workInteractions.id))
		.limit(Math.min(Math.max(p.limit, 1), 100));
}
