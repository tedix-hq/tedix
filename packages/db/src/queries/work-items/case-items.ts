import { and, asc, desc, eq, exists, gt, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import {
	workCaseItems as d1WorkCaseItems,
	workCases as d1WorkCases,
	type WorkCase,
} from "../../schema/work-cases";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { prefixedColumns } from "../../utils/select";
import type { WorkActor } from "./factory-state";
import {
	WorkControlError,
	requireWorkCase,
	requireWorkItem,
	workCaseObjective,
} from "./factory-validation";
import { lifecycleEventInsert } from "./work-item-lifecycle-statements";

/** Linked Work Item counts for a page of epics. */
export async function countWorkCaseItems(
	db: DbQueryClient,
	p: { orgId: string; caseIds: string[] },
): Promise<
	Map<
		string,
		{
			openItemCount: number;
			finishedItemCount: number;
			cancelledItemCount: number;
		}
	>
> {
	if (!p.caseIds.length) return new Map();
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.select({
			caseId: workCaseItems.caseId,
			openItemCount:
				sql<number>`count(*) filter (where ${inArray(workItems.disposition, ["proposed", "accepted"])})`
					.mapWith(Number)
					.as("open_item_count"),
			finishedItemCount:
				sql<number>`count(*) filter (where ${eq(workItems.disposition, "completed")})`
					.mapWith(Number)
					.as("finished_item_count"),
			cancelledItemCount:
				sql<number>`count(*) filter (where ${eq(workItems.disposition, "cancelled")})`
					.mapWith(Number)
					.as("cancelled_item_count"),
		})
		.from(workCaseItems)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workCaseItems.workItemId),
				eq(workItems.orgId, workCaseItems.orgId),
			),
		)
		.where(
			and(
				eq(workCaseItems.orgId, p.orgId),
				anyIds(db, workCaseItems.caseId, p.caseIds),
			),
		)
		.groupBy(workCaseItems.caseId);
	return new Map(rows.map(({ caseId, ...counts }) => [caseId, counts]));
}

/** Aggregate attempts across all linked Work, independent of attachment paging. */
export async function summarizeWorkCaseRunCost(
	db: DbQueryClient,
	p: { orgId: string; caseId: string },
) {
	const links = coreTable(db, d1WorkCaseItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const metadata = attempts.metadata;
	const estimate = (...path: string[]) => {
		const value = jsonRead(db, metadata, path, "number");
		return sql`CASE WHEN ${jsonType(db, metadata, path)} = 'number'
			AND ${value} BETWEEN 0 AND ${Number.MAX_VALUE} THEN ${value} END`;
	};
	// Match the Work Item cost display, including legacy estimates and unknown zeroes.
	const metricsCost = estimate("runnerMetrics", "estimatedCostUsd");
	const basis = jsonRead(db, metadata, ["runnerMetrics", "costBasis"]);
	const cost = sql`coalesce(
		CASE WHEN ${basis} = 'unknown' AND ${metricsCost} = 0 THEN NULL ELSE ${metricsCost} END,
		${estimate("runnerTelemetry", "estimatedCostUsd")},
		${estimate("estimatedCostUsd")}
	)`;
	const [summary] = await db
		.select({
			totalUsd: sql<number | null>`sum(1.0 * ${cost})`
				.mapWith(Number)
				.as("total_usd"),
			runs: sql<number>`count(*)`.mapWith(Number).as("runs"),
			unreported: sql<number>`count(*) - count(${cost})`
				.mapWith(Number)
				.as("unreported"),
		})
		.from(links)
		.innerJoin(
			attempts,
			and(
				eq(attempts.orgId, links.orgId),
				eq(attempts.workItemId, links.workItemId),
			),
		)
		.where(and(eq(links.orgId, p.orgId), eq(links.caseId, p.caseId)));
	return summary!;
}

export async function listWorkCasesForWorkItem(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string },
): Promise<WorkCase[]> {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workCases = coreTable(db, d1WorkCases);
	const rows = await db
		.select({
			workCase: {
				...prefixedColumns(workCases, "work_case"),
				objectiveId: workCaseObjective(db).as("work_case_objective_id"),
			},
		})
		.from(workCaseItems)
		.innerJoin(
			workCases,
			and(
				eq(workCases.id, workCaseItems.caseId),
				eq(workCases.orgId, workCaseItems.orgId),
			),
		)
		.where(
			and(
				eq(workCaseItems.orgId, p.orgId),
				eq(workCaseItems.workItemId, p.workItemId),
			),
		)
		.orderBy(desc(workCases.createdAt), desc(workCases.id))
		.limit(100);
	return rows.map((row) => row.workCase);
}

export function listWorkItemEpicMemberships(
	db: DbQueryClient,
	orgId: string,
	workItemIds: readonly string[],
) {
	const links = coreTable(db, d1WorkCaseItems);
	const epics = coreTable(db, d1WorkCases);
	return db
		.select({ workItemId: links.workItemId, id: epics.id, title: epics.title })
		.from(links)
		.innerJoin(
			epics,
			and(eq(epics.id, links.caseId), eq(epics.orgId, links.orgId)),
		)
		.where(
			and(eq(links.orgId, orgId), anyIds(db, links.workItemId, workItemIds)),
		);
}

export async function linkWorkItemToCase(
	db: DbQueryClient,
	p: {
		id: string;
		orgId: string;
		caseId: string;
		workItemId: string;
		rationale?: string | null;
		discoveredAt: string;
	},
) {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	await Promise.all([
		requireWorkCase(db, p.orgId, p.caseId),
		requireWorkItem(db, p.orgId, p.workItemId),
	]);
	return (await db.insert(workCaseItems).values(p).returning())[0]!;
}
/**
 * Undo for `linkWorkItemToCase`. Removes only the membership link; the Work
 * Item, its evidence and history stay. The removed link (rationale and
 * discovery time) is kept in an appended `work.case_detached` event, so the
 * link can be re-attached as it was.
 */
export async function detachWorkItemFromCase(
	db: DbQueryClient,
	p: {
		orgId: string;
		caseId: string;
		workItemId: string;
		actor: WorkActor;
		now: string;
	},
) {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const [, item] = await Promise.all([
		requireWorkCase(db, p.orgId, p.caseId),
		requireWorkItem(db, p.orgId, p.workItemId),
	]);
	const link = (
		await db
			.select()
			.from(workCaseItems)
			.where(
				and(
					eq(workCaseItems.orgId, p.orgId),
					eq(workCaseItems.caseId, p.caseId),
					eq(workCaseItems.workItemId, p.workItemId),
				),
			)
			.limit(1)
	)[0];
	if (!link)
		throw new WorkControlError(
			"NOT_FOUND",
			`Work Item ${p.workItemId} is not attached to epic ${p.caseId}`,
		);
	const storeWorkItems = coreTable(db, d1WorkItems);
	const [, deleted] = await db.batch([
		lifecycleEventInsert(db, {
			orgId: p.orgId,
			workItemId: p.workItemId,
			disposition: item.disposition,
			expectedVersion: item.version,
			eventType: "work.case_detached",
			actor: p.actor,
			occurredAt: p.now,
			payload: {
				caseId: p.caseId,
				linkId: link.id,
				rationale: link.rationale,
				discoveredAt: link.discoveredAt,
			},
		}),
		db
			.delete(workCaseItems)
			.where(
				and(
					eq(workCaseItems.id, link.id),
					exists(
						db
							.select({ id: storeWorkItems.id })
							.from(storeWorkItems)
							.where(
								and(
									eq(storeWorkItems.orgId, p.orgId),
									eq(storeWorkItems.id, p.workItemId),
									eq(storeWorkItems.disposition, item.disposition),
									eq(storeWorkItems.version, item.version),
								),
							),
					),
				),
			)
			.returning({ id: workCaseItems.id }),
	]);
	if (deleted.length === 0)
		throw new WorkControlError("CONFLICT", "Work Item version changed");
	return link;
}

export async function listWorkCaseItems(
	db: DbQueryClient,
	p: { orgId: string; caseId: string; cursor?: string; limit?: number },
) {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const limit = Math.min(Math.max(1, Math.trunc(p.limit ?? 100)), 500);
	const rows = await db
		.select()
		.from(workCaseItems)
		.where(
			and(
				eq(workCaseItems.orgId, p.orgId),
				eq(workCaseItems.caseId, p.caseId),
				p.cursor ? gt(workCaseItems.id, p.cursor) : undefined,
			),
		)
		.orderBy(asc(workCaseItems.id))
		.limit(limit + 1);
	const data = rows.slice(0, limit);
	return { data, nextCursor: rows.length > limit ? data.at(-1)!.id : null };
}
