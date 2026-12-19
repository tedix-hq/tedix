import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { recordWorkRelationEdges } from "../decision-graph-writers/work-relations";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	jsonParameter,
	sqliteIndexHint,
} from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import { decisionEdges } from "../../schema/decision-graph";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { lifecycleEventInsert } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import { dependencyBlocks } from "./dependency-readiness";
import { WorkFactoryError, type WorkActor } from "./factory-state";
import { and, asc, desc, eq, exists, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workEvents } from "../../schema/work-events";
import type {
	WorkItemDisposition,
	WorkItemRelationType,
} from "../../schema/work-item-enums";
import {
	type WorkItemRelation,
	workItemRelations,
	workItems,
} from "../../schema/work-items";

export interface AddWorkItemRelationParams {
	id: string;
	orgId: string;
	fromWorkItemId: string;
	toWorkItemId: string;
	relationType: WorkItemRelationType;
	metadata?: Record<string, JsonValue>;
	createdAt: string;
	actor?: WorkActor;
}

export async function addWorkItemRelation(
	db: DbQueryClient,
	params: AddWorkItemRelationParams,
): Promise<WorkItemRelation> {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	if (params.fromWorkItemId === params.toWorkItemId)
		throw new WorkFactoryError(
			"INVALID_INPUT",
			"A Work Item cannot relate to itself",
		);
	const endpoints = await db
		.select({ id: items.id })
		.from(items)
		.where(
			and(eq(items.orgId, params.orgId), eq(items.id, params.fromWorkItemId)),
		)
		.limit(1);
	const target = await db
		.select({ id: items.id })
		.from(items)
		.where(
			and(eq(items.orgId, params.orgId), eq(items.id, params.toWorkItemId)),
		)
		.limit(1);
	if (!endpoints[0] || !target[0])
		throw new WorkFactoryError(
			"NOT_FOUND",
			"Both relation endpoints must exist in the organization",
		);
	const { actor, ...row } = params;
	const insert = db
		.insert(relations)
		.values({ ...row, metadata: row.metadata ?? {} })
		.onConflictDoNothing()
		.returning();
	let inserted: WorkItemRelation | undefined;
	if (actor) {
		const events = coreTable(db, workEvents);
		// The event selects the row just inserted: a repeated relation inserts none.
		[[inserted]] = await db.batch([
			insert,
			db.insert(events).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: relations.orgId,
						workItemId: relations.fromWorkItemId,
						eventType: sql<string>`'work.relation_added'`.as("event_type"),
						actorType: sql<typeof actor.type>`${actor.type}`.as("actor_type"),
						actorId: sql<string>`${actor.id}`.as("actor_id"),
						actorSessionId: sql<string | null>`${actor.sessionId ?? null}`.as(
							"actor_session_id",
						),
						payload: sql<
							Record<string, JsonValue>
						>`${jsonParameter(db, { toWorkItemId: params.toWorkItemId, kind: params.relationType })}`.as(
							"payload",
						),
						occurredAt: sql<string>`${params.createdAt}`.as("occurred_at"),
					})
					.from(relations)
					.where(
						and(eq(relations.orgId, params.orgId), eq(relations.id, params.id)),
					)
					.limit(1),
			),
		]);
	} else inserted = (await insert)[0];
	if (!inserted) {
		// The same (from, to, type) relation already exists: return it unchanged.
		const existing = (
			await db
				.select()
				.from(relations)
				.where(
					and(
						eq(relations.orgId, params.orgId),
						eq(relations.fromWorkItemId, params.fromWorkItemId),
						eq(relations.toWorkItemId, params.toWorkItemId),
						eq(relations.relationType, params.relationType),
					),
				)
				.limit(1)
		)[0];
		if (existing) return existing;
		throw new Error("Work relation insert conflicted but no row was found");
	}
	await recordWorkRelationEdges(db, params.orgId, [inserted]);
	noteWorkItemChange(params.orgId, params.fromWorkItemId);
	noteWorkItemChange(params.orgId, params.toWorkItemId);
	return inserted;
}

export interface WorkItemDependencyRow {
	id: string;
	title: string;
	disposition: WorkItemDisposition;
}

const WORK_ITEM_DEPENDENCY_LIMIT = 200;

export async function queryWorkItemBlockers(
	db: DbQueryClient,
	workItemId: string,
	orgId: string,
	options?: { blockerWorkItemId: string },
): Promise<WorkItemDependencyRow[]> {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	return (
		db
			.select({
				id: items.id,
				title: items.title,
				disposition: items.disposition,
			})
			.from(relations)
			.innerJoin(
				items,
				and(
					eq(items.id, relations.fromWorkItemId),
					eq(items.orgId, relations.orgId),
				),
			)
			.where(
				and(
					eq(relations.toWorkItemId, workItemId),
					eq(relations.relationType, "blocks"),
					eq(relations.orgId, orgId),
					options
						? eq(relations.fromWorkItemId, options.blockerWorkItemId)
						: undefined,
				),
			)
			// A capped read must still expose a pending blocker to the dispatch gate.
			.orderBy(
				asc(inArray(items.disposition, ["completed", "cancelled"])),
				asc(items.createdAt),
				asc(items.id),
			)
			.limit(options ? 1 : WORK_ITEM_DEPENDENCY_LIMIT)
	);
}

export function listActiveWorkItemBlockers(
	db: DbQueryClient,
	orgId: string,
	workItemIds: readonly string[],
	scope?: { projectId: string; limit: number },
) {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	return db
		.select({
			workItemId: relations.toWorkItemId,
			id: items.id,
			title: items.title,
		})
		.from(relations)
		.innerJoin(
			items,
			and(
				eq(items.id, relations.fromWorkItemId),
				eq(items.orgId, relations.orgId),
			),
		)
		.where(
			and(
				// For a bounded group page, seek its incoming edges by target.
				scope
					? sql`${sqliteIndexHint(db, relations.orgId)} = ${orgId}`
					: eq(relations.orgId, orgId),
				anyIds(db, relations.toWorkItemId, workItemIds),
				scope ? eq(items.projectId, scope.projectId) : undefined,
				eq(relations.relationType, "blocks"),
				dependencyBlocks(
					db,
					{
						orgId: relations.orgId,
						fromId: relations.fromWorkItemId,
						toId: relations.toWorkItemId,
						metadata: relations.metadata,
					},
					items,
				),
			),
		)
		.orderBy(asc(items.createdAt), asc(items.id))
		.limit(scope?.limit ?? 1000);
}

export async function findWorkItemsBlockedBy(
	db: DbQueryClient,
	blockerWorkItemId: string,
	orgId: string,
): Promise<WorkItemDependencyRow[]> {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	return db
		.select({
			id: items.id,
			title: items.title,
			disposition: items.disposition,
		})
		.from(relations)
		.innerJoin(
			items,
			and(
				eq(items.id, relations.toWorkItemId),
				eq(items.orgId, relations.orgId),
			),
		)
		.where(
			and(
				eq(relations.fromWorkItemId, blockerWorkItemId),
				eq(relations.relationType, "blocks"),
				// Seek the blocker's edges rather than scanning the tenant's edges.
				sql`${sqliteIndexHint(db, relations.orgId)} = ${orgId}`,
			),
		)
		.orderBy(
			asc(inArray(items.disposition, ["completed", "cancelled"])),
			asc(items.createdAt),
			asc(items.id),
		)
		.limit(WORK_ITEM_DEPENDENCY_LIMIT);
}

export interface WorkItemRelationRow {
	relation: WorkItemRelation;
	fromTitle: string;
	toTitle: string;
}

export async function listWorkItemRelations(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId?: string;
		projectId?: string;
		limit?: number;
		offset?: number;
	},
): Promise<{ relations: WorkItemRelation[]; truncated: boolean }> {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	const limit = Math.min(500, Math.max(1, params.limit ?? 200));
	const rows = await db
		.select()
		.from(relations)
		.where(
			and(
				eq(relations.orgId, params.orgId),
				params.workItemId
					? eq(relations.fromWorkItemId, params.workItemId)
					: undefined,
				params.projectId
					? exists(
							db
								.select({ id: items.id })
								.from(items)
								.where(
									and(
										eq(items.id, relations.fromWorkItemId),
										eq(items.orgId, params.orgId),
										eq(items.projectId, params.projectId),
									),
								)
								.limit(1),
						)
					: undefined,
			),
		)
		.orderBy(
			params.workItemId ? desc(relations.createdAt) : asc(relations.createdAt),
			relations.id,
		)
		.limit(limit + 1)
		.offset(params.offset ?? 0);
	return { relations: rows.slice(0, limit), truncated: rows.length > limit };
}

/** The recursive predicate repeats validation at write time, including concurrent edits. */
export async function setWorkItemParent(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		parentWorkItemId: string | null;
		expectedWorkItemVersion: number;
		actor: WorkActor;
	},
) {
	const items = coreTable(db, workItems);
	const prior = await getWorkItemById(db, params.workItemId, params.orgId);
	if (!prior) throw new WorkFactoryError("NOT_FOUND", "Work Item not found");
	const visited = new Set([prior.id]);
	let ancestorId = params.parentWorkItemId;
	while (ancestorId) {
		if (visited.has(ancestorId))
			throw new WorkFactoryError(
				"INVALID_INPUT",
				"Work Item parent would create a cycle",
			);
		visited.add(ancestorId);
		const ancestor = await getWorkItemById(db, ancestorId, params.orgId);
		if (!ancestor)
			throw new WorkFactoryError(
				"NOT_FOUND",
				"Parent Work Item not found in organization",
			);
		if (
			ancestorId === params.parentWorkItemId &&
			ancestor.disposition === "cancelled"
		)
			throw new WorkFactoryError("NOT_READY", "Parent Work Item is cancelled");
		ancestorId = ancestor.parentWorkItemId;
	}
	const now = new Date().toISOString();
	const specificationUpdateId = crypto.randomUUID();
	const parentGuard =
		params.parentWorkItemId === null
			? undefined
			: sql`
 EXISTS (SELECT 1 FROM ${items} p WHERE p.id = ${params.parentWorkItemId} AND p.org_id = ${params.orgId} AND p.disposition <> 'cancelled' LIMIT 1)
 AND NOT EXISTS (
 WITH RECURSIVE ancestors(id, parent_id) AS (
 SELECT p.id, p.parent_work_item_id FROM ${items} p WHERE p.id = ${params.parentWorkItemId} AND p.org_id = ${params.orgId}
 UNION
 SELECT p.id, p.parent_work_item_id FROM ${items} p JOIN ancestors a ON p.id = a.parent_id WHERE p.org_id = ${params.orgId}
 ) SELECT 1 FROM ancestors WHERE id = ${prior.id} LIMIT 1
 )`;
	const [rows] = await db.batch([
		db
			.update(items)
			.set({
				parentWorkItemId: params.parentWorkItemId,
				version: sql`${items.version} + 1`,
				updatedAt: now,
				metadata: { ...prior.metadata, specificationUpdateId },
				admissionSpecRevision: crypto.randomUUID(),
			})
			.where(
				and(
					eq(items.orgId, params.orgId),
					eq(items.id, prior.id),
					eq(items.version, params.expectedWorkItemVersion),
					eq(items.version, prior.version),
					parentGuard,
				),
			)
			.returning({ id: items.id }),
		lifecycleEventInsert(db, {
			orgId: params.orgId,
			workItemId: prior.id,
			disposition: prior.disposition,
			expectedVersion: prior.version + 1,
			specificationUpdateId,
			eventType: "work.parent_changed",
			actor: params.actor,
			occurredAt: now,
			payload: { from: prior.parentWorkItemId, to: params.parentWorkItemId },
		}),
	]);
	if (!rows[0])
		throw new WorkFactoryError(
			"NOT_READY",
			"Work or parent changed before parent update",
		);
	return (await getWorkItemById(db, prior.id, params.orgId))!;
}

export async function removeWorkItemRelation(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		relatedWorkItemId: string;
		kind: WorkItemRelationType;
		actor: WorkActor;
	},
) {
	const relations = coreTable(db, workItemRelations);
	const events = coreTable(db, workEvents);
	const edges = coreTable(db, decisionEdges);
	const where = and(
		eq(relations.orgId, params.orgId),
		eq(relations.fromWorkItemId, params.workItemId),
		eq(relations.toWorkItemId, params.relatedWorkItemId),
		eq(relations.relationType, params.kind),
	);
	const now = new Date().toISOString();
	// Insert from the existing relation before deletion: no event for a repeated removal.
	const [, removed] = await db.batch([
		db.insert(events).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: relations.orgId,
					workItemId: relations.fromWorkItemId,
					eventType: sql<string>`'work.relation_removed'`.as("event_type"),
					actorType: sql<typeof params.actor.type>`${params.actor.type}`.as(
						"actor_type",
					),
					actorId: sql<string>`${params.actor.id}`.as("actor_id"),
					actorSessionId: sql<
						string | null
					>`${params.actor.sessionId ?? null}`.as("actor_session_id"),
					payload: sql<
						Record<string, JsonValue>
					>`${jsonParameter(db, { relatedWorkItemId: params.relatedWorkItemId, kind: params.kind })}`.as(
						"payload",
					),
					occurredAt: sql<string>`${now}`.as("occurred_at"),
				})
				.from(relations)
				.where(where)
				.limit(1),
		),
		db.delete(relations).where(where).returning({ id: relations.id }),
		db
			.delete(edges)
			.where(
				and(
					eq(edges.orgId, params.orgId),
					eq(edges.source, "work_link"),
					eq(edges.fromKind, "work_item"),
					eq(edges.fromId, params.workItemId),
					eq(edges.toKind, "work_item"),
					eq(edges.toId, params.relatedWorkItemId),
					sql`${edges.kind} = ${params.kind}`,
				),
			),
	]);
	if (removed.length) {
		noteWorkItemChange(params.orgId, params.workItemId);
		noteWorkItemChange(params.orgId, params.relatedWorkItemId);
	}
	return { removed: removed.length > 0 };
}
