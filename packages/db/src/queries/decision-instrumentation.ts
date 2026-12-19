import { and, asc, desc, eq, getColumns, gt, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore, sqliteIndexHint } from "../core-store/dialect";
import {
	decisionExposures,
	decisionOutcomeLabels,
} from "../schema/learning-feedback";
import {
	workInteractions,
	workInteractionStoredColumns,
} from "../schema/work-interactions";
import { workApprovalProposals } from "../schema/work-approvals";
import { workItems, workItemStoredColumns } from "../schema/work-items";
import {
	tediApprovalRequests,
	approvalRequestStoredColumns,
} from "../schema/approvals";
import type { DbQueryClient } from "../query-client";

export async function listDecisionInstrumentationSources(
	db: DbQueryClient,
	p: {
		organizationId: string;
		actorId: string;
		cardIds: string[];
		mayReadApprovals: boolean;
	},
) {
	const postgres = coreStore(db) === "postgres";
	const cards = coreTable(db, workInteractions);
	const proposalRows = coreTable(db, workApprovalProposals);
	const approvalRows = coreTable(db, tediApprovalRequests);
	const itemsTable = coreTable(db, workItems);
	const [interactions, proposals, approvals] = await db.batch([
		db
			.select(postgres ? getColumns(cards) : workInteractionStoredColumns)
			.from(cards)
			.where(
				and(
					eq(cards.orgId, p.organizationId),
					eq(cards.targetType, "user"),
					eq(cards.targetId, p.actorId),
					anyIds(db, cards.id, p.cardIds),
				),
			),
		db
			.select()
			.from(proposalRows)
			.where(
				and(
					eq(proposalRows.orgId, p.organizationId),
					eq(proposalRows.approverType, "user"),
					eq(proposalRows.approverId, p.actorId),
					anyIds(
						db,
						proposalRows.id,
						p.cardIds
							.filter((id) => id.startsWith("work-approval:"))
							.map((id) => id.slice(14)),
					),
				),
			),
		db
			.select(
				postgres ? getColumns(approvalRows) : approvalRequestStoredColumns,
			)
			.from(approvalRows)
			.where(
				and(
					eq(approvalRows.orgId, p.organizationId),
					anyIds(
						db,
						approvalRows.id,
						p.mayReadApprovals
							? p.cardIds
									.filter((id) => id.startsWith("approval:"))
									.map((id) => id.slice(9))
							: [],
					),
				),
			),
	]);
	const ids = [
		...new Set([
			...interactions.flatMap((r) => (r.workItemId ? [r.workItemId] : [])),
			...proposals.map((r) => r.workItemId),
		]),
	];
	const items = await db
		.select(postgres ? getColumns(itemsTable) : workItemStoredColumns)
		.from(itemsTable)
		.where(
			and(
				eq(itemsTable.orgId, p.organizationId),
				anyIds(db, itemsTable.id, ids),
			),
		);

	return { interactions, proposals, approvals, items };
}

export async function insertDecisionExposure(
	db: DbQueryClient,
	row: typeof decisionExposures.$inferInsert,
) {
	const exposures = coreTable(db, decisionExposures);
	await db.insert(exposures).values(row).onConflictDoNothing();
	return db
		.select()
		.from(exposures)
		.where(
			and(
				eq(exposures.organizationId, row.organizationId),
				eq(exposures.actorId, row.actorId),
				eq(exposures.id, row.id),
			),
		)
		.limit(1);
}

export async function listDecisionInstrumentation(
	db: DbQueryClient,
	p: {
		organizationId: string;
		actorId: string;
		cardId?: string;
		classId?: string;
		now: string;
		limit: number;
	},
) {
	const exposures = coreTable(db, decisionExposures);
	const labels = coreTable(db, decisionOutcomeLabels);
	const scope = and(
		// This tautology offers the ordered index only to the list, preserving
		// receipt lookups through the narrower tenant/person/card index.
		coreStore(db) === "d1"
			? sql`${sqliteIndexHint(db, exposures.occurredAt)} >= ''`
			: sql`${exposures.occurredAt} >= ''`,
		eq(exposures.organizationId, p.organizationId),
		eq(exposures.actorId, p.actorId),
		gt(exposures.expiresAt, p.now),
		p.cardId ? eq(exposures.cardId, p.cardId) : undefined,
		p.classId ? eq(exposures.classId, p.classId) : undefined,
	);
	const exposureRows = await db
		.select()
		.from(exposures)
		.where(scope)
		.orderBy(desc(exposures.occurredAt), asc(exposures.id))
		.limit(p.limit);
	const labelRows = await db
		.select()
		.from(labels)
		.where(
			and(
				eq(labels.organizationId, p.organizationId),
				eq(labels.actorId, p.actorId),
				gt(labels.expiresAt, p.now),
				p.cardId ? eq(labels.cardId, p.cardId) : undefined,
				p.classId ? eq(labels.classId, p.classId) : undefined,
			),
		)
		.orderBy(desc(labels.observedAt), asc(labels.id))
		.limit(p.limit * 3);
	return { exposures: exposureRows, labels: labelRows };
}
