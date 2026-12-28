import { and, asc, desc, eq, getColumns, gt, sql } from "drizzle-orm";
import {
	decisionExposures,
	decisionOutcomeLabels,
} from "../schema-pg/tables/memory";
import { tediApprovalRequests } from "../schema-pg/tables/tedis";
import { workApprovalProposals, workItems } from "../schema-pg/tables/work";
import { workInteractions } from "../schema-pg/tables/work-interactions";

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
	const cards = workInteractions;
	const proposalRows = workApprovalProposals;
	const approvalRows = tediApprovalRequests;
	const itemsTable = workItems;
	const [interactions, proposals, approvals] = await db.batch([
		db
			.select(getColumns(cards))
			.from(cards)
			.where(
				and(
					eq(cards.orgId, p.organizationId),
					eq(cards.targetType, "user"),
					eq(cards.targetId, p.actorId),
					sql`${cards.id} = ANY(${sql.param(p.cardIds)}::text[])`,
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
					sql`${proposalRows.id} = ANY(${sql.param(
						p.cardIds
							.filter((id) => id.startsWith("work-approval:"))
							.map((id) => id.slice(14)),
					)}::text[])`,
				),
			),
		db
			.select(getColumns(approvalRows))
			.from(approvalRows)
			.where(
				and(
					eq(approvalRows.orgId, p.organizationId),
					sql`${approvalRows.id} = ANY(${sql.param(
						p.mayReadApprovals
							? p.cardIds
									.filter((id) => id.startsWith("approval:"))
									.map((id) => id.slice(9))
							: [],
					)}::text[])`,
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
		.select(getColumns(itemsTable))
		.from(itemsTable)
		.where(
			and(
				eq(itemsTable.orgId, p.organizationId),
				sql`${itemsTable.id} = ANY(${sql.param(ids)}::text[])`,
			),
		);

	return { interactions, proposals, approvals, items };
}

export async function insertDecisionExposure(
	db: DbQueryClient,
	row: typeof decisionExposures.$inferInsert,
) {
	const exposures = decisionExposures;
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
	const exposures = decisionExposures;
	const labels = decisionOutcomeLabels;
	const scope = and(
		// This tautology offers the ordered index only to the list, preserving
		// receipt lookups through the narrower tenant/person/card index.
		sql`${exposures.occurredAt} >= ''`,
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
