import { and, eq, sql } from "drizzle-orm";
import type { RepositoryObserverConfig } from "@tedix/api-contract/schemas/repository-observer";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonWrite,
	sqliteIndexHint,
} from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { projects as d1Projects } from "../schema/projects";
import {
	workItems as d1WorkItems,
	workItemStoredColumns as d1StoredColumns,
} from "../schema/work-items";
import { getRepositoryObservation } from "./repository-observations";
import {
	observerFlag,
	openObservation,
	reportFlag,
} from "./repository-observer";
import { selectedStoredColumns } from "./work-items/factory-state";

/** One repair recipe may win per incident, including overlapping requests for different lessons. */
export async function claimRepositoryRepair(
	db: DbQueryClient,
	orgId: string,
	id: string,
	lessonId: string,
	recipeKey = lessonId,
	kind = "source_patch",
) {
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.update(workItems)
		.set({
			metadata: jsonWrite(
				db,
				jsonWrite(
					db,
					jsonWrite(db, workItems.metadata, ["repairLessonId"], lessonId),
					["repairKey"],
					recipeKey,
				),
				["repairKind"],
				kind,
			),
		})
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.id, id),
				sql`${jsonRead(db, workItems.metadata, ["repairLessonId"])} IS NULL`,
				sql`${observerFlag(db)} = 1`,
			),
		)
		.returning({ id: workItems.id });
	if (rows.length) return true;
	const existing = await getRepositoryObservation(db, orgId, id);
	return existing?.metadata?.repairKey === recipeKey;
}

/**
 * Claim a small retryable page before doing any external orchestration.
 *
 * Scheduled calls restrict discovery to the organization and IDs claimed from
 * work_due. The partial index still supports explicit on-demand maintenance.
 */
export async function overdueRepositoryObservations(
	db: DbQueryClient,
	now: string,
	scope?: { orgId: string; ids: string[] },
) {
	const workItems = coreTable(db, d1WorkItems);
	const candidates = db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				scope
					? and(
							eq(workItems.orgId, scope.orgId),
							anyIds(db, workItems.id, scope.ids),
						)
					: undefined,
				openObservation(db),
				sql`${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'ship_red'`,
				coreStore(db) === "d1"
					? sql`${sqliteIndexHint(db, workItems.deadline)} <= ${now}`
					: sql`${workItems.deadline} <= ${now}`,
				sql`coalesce(${reportFlag(db, workItems.metadata, ["latestReport", "stillRed"])}, ${reportFlag(db, workItems.metadata, ["report", "stillRed"])}, 1) = 1`,
				sql`${jsonRead(db, workItems.metadata, ["observerEscalatedAt"])} IS NULL`,
				sql`coalesce(${jsonRead(db, workItems.metadata, ["observerRetryAt"])}, '') <= ${now}`,
			),
		)
		.orderBy(
			sql`coalesce(${jsonRead(db, workItems.metadata, ["observerRetryAt"])}, '')`,
			workItems.deadline,
			workItems.id,
		)
		.limit(5);
	const retryAt = new Date(Date.parse(now) + 5 * 60_000).toISOString();
	return db
		.update(workItems)
		.set({
			metadata: jsonWrite(
				db,
				jsonWrite(db, workItems.metadata, ["observerRetryAt"], retryAt),
				["observerMaintenanceReason"],
				"in_progress",
			),
		})
		.where(sql`${workItems.id} IN (${candidates})`)
		.returning(selectedStoredColumns(db, d1WorkItems, d1StoredColumns));
}

export async function finishRepositoryObserverEscalation(
	db: DbQueryClient,
	row: { orgId: string; id: string },
	now: string,
	reason: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	return db
		.update(workItems)
		.set({
			metadata:
				reason === "delivered"
					? jsonWrite(
							db,
							jsonWrite(db, workItems.metadata, ["observerEscalatedAt"], now),
							["observerMaintenanceReason"],
							reason,
						)
					: jsonWrite(
							db,
							workItems.metadata,
							["observerMaintenanceReason"],
							reason,
						),
		})
		.where(and(eq(workItems.orgId, row.orgId), eq(workItems.id, row.id)));
}

/** At-most-once delivery to the independently authenticated ops workflow. A lost response escalates. */
export async function claimRepositoryRetryDelivery(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.update(workItems)
		.set({
			metadata: jsonWrite(
				db,
				workItems.metadata,
				["repairDeliveredAt"],
				new Date().toISOString(),
			),
		})
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.id, id),
				sql`${jsonRead(db, workItems.metadata, ["repairKind"])} = 'retry'`,
				sql`${jsonRead(db, workItems.metadata, ["repairDeliveredAt"])} IS NULL`,
				sql`coalesce(${reportFlag(db, workItems.metadata, ["latestReport", "stillRed"])}, ${reportFlag(db, workItems.metadata, ["report", "stillRed"])}) = 1`,
			),
		)
		.returning({
			evidenceUrl:
				sql<string>`${jsonRead(db, workItems.metadata, ["event", "evidenceUrl"])}`.as(
					"evidence_url",
				),
		});
	return rows[0]?.evidenceUrl ?? null;
}

/** Record that the owner tedi was woken for an observation. */
export async function claimRepositoryObserverWake(
	db: DbQueryClient,
	p: { orgId: string; id: string; now: string },
): Promise<boolean> {
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.update(workItems)
		.set({
			metadata: jsonWrite(db, workItems.metadata, ["observerWokenAt"], p.now),
		})
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.id, p.id),
				sql`${observerFlag(db)} = 1`,
			),
		)
		.returning({ id: workItems.id });
	return rows.length === 1;
}

/** Forget a wake that never reached the owner, so the retried event wakes it again. */
export async function releaseRepositoryObserverWake(
	db: DbQueryClient,
	p: { orgId: string; id: string },
) {
	const workItems = coreTable(db, d1WorkItems);
	await db
		.update(workItems)
		.set({
			metadata:
				coreStore(db) === "d1"
					? sql`json_remove(${workItems.metadata}, '$.observerWokenAt')`
					: sql`${workItems.metadata} - 'observerWokenAt'`,
		})
		.where(and(eq(workItems.orgId, p.orgId), eq(workItems.id, p.id)));
}

/** Dedicated human-authorized route; generic project metadata edits preserve this key atomically. */
export async function configureRepositoryObserver(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
	config: RepositoryObserverConfig,
	now: string,
) {
	const projects = coreTable(db, d1Projects);
	const rows = await db
		.update(projects)
		.set({
			metadata: jsonWrite(
				db,
				projects.metadata,
				["repositoryObserver"],
				config,
			),
			updatedAt: now,
		})
		.where(and(eq(projects.orgId, orgId), eq(projects.id, projectId)))
		.returning({ id: projects.id });
	return rows.length === 1;
}
