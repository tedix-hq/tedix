import { and, eq, sql } from "drizzle-orm";
import type { RepositoryObserverConfig } from "@tedix/api-contract/schemas/repository-observer";
import type { DbQueryClient } from "../query-client";
import { workItemStoredColumns as d1StoredColumns } from "../schema/work-items";
import { getRepositoryObservation } from "./repository-observations";
import {
	observationProject,
	observerFlag,
	openObservation,
	reportFlag,
} from "./repository-observer";
import { selectedStoredColumns } from "./work-items/factory-state";
import { anyIds, jsonRead, jsonWrite } from "../core-store/pg-sql";
import { projects, workItems } from "../schema-pg/tables/work";

/** One repair recipe may win per incident, including overlapping requests for different lessons. */
export async function claimRepositoryRepair(
	db: DbQueryClient,
	orgId: string,
	id: string,
	lessonId: string,
	recipeKey = lessonId,
	kind = "source_patch",
) {
	const rows = await db
		.update(workItems)
		.set({
			metadata: jsonWrite(
				jsonWrite(
					jsonWrite(workItems.metadata, ["repairLessonId"], lessonId),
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
				sql`${jsonRead(workItems.metadata, ["repairLessonId"])} IS NULL`,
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
	const candidates = db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				scope
					? and(
							eq(workItems.orgId, scope.orgId),
							anyIds(workItems.id, scope.ids),
						)
					: undefined,
				openObservation(db),
				sql`${jsonRead(workItems.metadata, ["event", "kind"])} = 'ship_red'`,
				sql`${workItems.deadline} <= ${now}`,
				sql`coalesce(${reportFlag(workItems.metadata, ["latestReport", "stillRed"])}, ${reportFlag(workItems.metadata, ["report", "stillRed"])}, 1) = 1`,
				sql`${jsonRead(workItems.metadata, ["observerEscalatedAt"])} IS NULL`,
				sql`coalesce(${jsonRead(workItems.metadata, ["observerRetryAt"])}, '') <= ${now}`,
			),
		)
		.orderBy(
			sql`coalesce(${jsonRead(workItems.metadata, ["observerRetryAt"])}, '')`,
			workItems.deadline,
			workItems.id,
		)
		.limit(5);
	const retryAt = new Date(Date.parse(now) + 5 * 60_000).toISOString();
	return db
		.update(workItems)
		.set({
			metadata: jsonWrite(
				jsonWrite(workItems.metadata, ["observerRetryAt"], retryAt),
				["observerMaintenanceReason"],
				"in_progress",
			),
		})
		.where(sql`${workItems.id} IN (${candidates})`)
		.returning({
			...selectedStoredColumns(workItems, d1StoredColumns),
			projectId: observationProject().as("project_id"),
		});
}

export async function finishRepositoryObserverEscalation(
	db: DbQueryClient,
	row: { orgId: string; id: string },
	now: string,
	reason: string,
) {
	return db
		.update(workItems)
		.set({
			metadata:
				reason === "delivered"
					? jsonWrite(
							jsonWrite(workItems.metadata, ["observerEscalatedAt"], now),
							["observerMaintenanceReason"],
							reason,
						)
					: jsonWrite(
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
	const rows = await db
		.update(workItems)
		.set({
			metadata: jsonWrite(
				workItems.metadata,
				["repairDeliveredAt"],
				new Date().toISOString(),
			),
		})
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.id, id),
				// A release may have recovered the failure; never re-run it then.
				sql`${workItems.disposition} IN ('proposed','accepted')`,
				sql`${jsonRead(workItems.metadata, ["repairKind"])} = 'retry'`,
				sql`${jsonRead(workItems.metadata, ["repairDeliveredAt"])} IS NULL`,
				sql`coalesce(${reportFlag(workItems.metadata, ["latestReport", "stillRed"])}, ${reportFlag(workItems.metadata, ["report", "stillRed"])}) = 1`,
			),
		)
		.returning({
			evidenceUrl:
				sql<string>`${jsonRead(workItems.metadata, ["event", "evidenceUrl"])}`.as(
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
	const rows = await db
		.update(workItems)
		.set({
			metadata: jsonWrite(workItems.metadata, ["observerWokenAt"], p.now),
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
	await db
		.update(workItems)
		.set({
			metadata: sql`${workItems.metadata} - 'observerWokenAt'`,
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
	const rows = await db
		.update(projects)
		.set({
			metadata: jsonWrite(projects.metadata, ["repositoryObserver"], config),
			updatedAt: now,
		})
		.where(and(eq(projects.orgId, orgId), eq(projects.id, projectId)))
		.returning({ id: projects.id });
	return rows.length === 1;
}
