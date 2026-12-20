import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { recordWorkRelationEdges } from "../decision-graph-writers/work-relations";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import { decisionEdges } from "../../schema/decision-graph";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { lifecycleEventInsert } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import { WorkFactoryError, type WorkActor } from "./factory-state";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workEvents } from "../../schema/work-events";
import type { WorkItemRelationType } from "../../schema/work-item-enums";
import {
	type WorkItemRelation,
	workItemRelations,
	workItems,
} from "../../schema/work-items";

import {
	findWorkItemsBlockedBy as readWorkItemsBlockedBy,
	listActiveWorkItemBlockers as readActiveWorkItemBlockers,
	listWorkItemRelations as readWorkItemRelations,
	queryWorkItemBlockers as readWorkItemBlockers,
	type WorkItemDependencyRow as DependencyRow,
	type WorkItemRelationRow as RelationRow,
} from "./relation-reads";

// Keep the existing relation API, including the batchable blocker query builder.
export const findWorkItemsBlockedBy = readWorkItemsBlockedBy;
export const listActiveWorkItemBlockers = readActiveWorkItemBlockers;
export const listWorkItemRelations = readWorkItemRelations;
export const queryWorkItemBlockers = readWorkItemBlockers;
export type WorkItemDependencyRow = DependencyRow;
export type WorkItemRelationRow = RelationRow;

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
