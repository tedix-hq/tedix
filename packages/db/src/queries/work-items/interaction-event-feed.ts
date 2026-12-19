/** Identifier-only keyset feeds of interaction requests and responses for MCP events. */
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import { and, asc, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractions as d1WorkInteractions,
	type WorkInteraction,
	type WorkInteractionKind,
	type WorkInteractionTargetType,
} from "../../schema/work-interactions";
import { excludeWorkItemProject } from "./project-access";

function excludeInteractionProject(
	db: DbQueryClient,
	workInteractions: typeof d1WorkInteractions,
	orgId: string,
	excludeProjectId?: string,
) {
	if (!excludeProjectId) return undefined;
	return and(
		or(
			isNull(workInteractions.projectId),
			ne(workInteractions.projectId, excludeProjectId),
		),
		excludeWorkItemProject(
			db,
			workInteractions.workItemId,
			orgId,
			excludeProjectId,
		),
	);
}

/** Identifier-only projection for the MCP interaction event feed. */
export type RequestedWorkInteractionEventRow = Pick<
	WorkInteraction,
	| "id"
	| "workItemId"
	| "projectId"
	| "kind"
	| "targetType"
	| "targetId"
	| "creatorType"
	| "dueAt"
	| "createdAt"
>;

/** Org-scoped ascending keyset read; private content is never selected. */
export async function listRequestedWorkInteractionEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		laneRequestsOnly?: boolean;
		after: { at: string; id: string } | null;
		workItemId?: string;
		targetId?: string;
		kind?: WorkInteractionKind;
		excludeProjectId?: string;
		limit: number;
	},
): Promise<RequestedWorkInteractionEventRow[]> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: workInteractions.id,
			workItemId: workInteractions.workItemId,
			projectId: workInteractions.projectId,
			kind: workInteractions.kind,
			targetType: workInteractions.targetType,
			targetId: workInteractions.targetId,
			creatorType: workInteractions.creatorType,
			dueAt: workInteractions.dueAt,
			createdAt: workInteractions.createdAt,
		})
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				excludeInteractionProject(
					db,
					workInteractions,
					p.orgId,
					p.excludeProjectId,
				),
				p.workItemId
					? eq(workInteractions.workItemId, p.workItemId)
					: undefined,
				p.targetId ? eq(workInteractions.targetId, p.targetId) : undefined,
				p.kind ? eq(workInteractions.kind, p.kind) : undefined,
				p.laneRequestsOnly
					? sql`${workInteractions.kind} = 'handoff' AND ${workInteractions.targetType} = 'user' AND ${workInteractions.workItemId} IS NOT NULL AND ${workInteractions.status} = 'open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt} > ${new Date().toISOString()}) AND ${jsonRead(db, workInteractions.metadata, ["laneRequest", "harness"])} IN ('codex','claude-code')`
					: undefined,
				sql`(${workInteractions.targetType}<>'user' OR coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed'))`,
				p.after
					? sql`(${workInteractions.createdAt}>${p.after.at} OR (${workInteractions.createdAt}=${p.after.at} AND ${workInteractions.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(p.limit);
}

/** Newest interaction position in the org, used to poll "from now". */
export async function getLatestWorkInteractionPosition(
	db: DbQueryClient,
	orgId: string,
	excludeProjectId?: string,
): Promise<{ at: string; id: string } | null> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const [row] = await db
		.select({ at: workInteractions.createdAt, id: workInteractions.id })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, orgId),
				excludeInteractionProject(
					db,
					workInteractions,
					orgId,
					excludeProjectId,
				),
			),
		)
		.orderBy(desc(workInteractions.createdAt), desc(workInteractions.id))
		.limit(1);
	return row ?? null;
}

/** ID-only response feed; joined parent scope is required for Work Item filters. */
export async function listWorkInteractionResponseEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		after: { at: string; id: string } | null;
		requestId?: string;
		workItemId?: string;
		responderType?: WorkInteractionTargetType;
		limit: number;
	},
) {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: workInteractionResponses.id,
			interactionId: workInteractionResponses.interactionId,
			responderType: workInteractionResponses.responderType,
			responderId: workInteractionResponses.responderId,
			respondedAt: workInteractionResponses.respondedAt,
			workItemId: workInteractions.workItemId,
		})
		.from(workInteractionResponses)
		.innerJoin(
			workInteractions,
			and(
				eq(workInteractions.orgId, workInteractionResponses.orgId),
				eq(workInteractions.id, workInteractionResponses.interactionId),
			),
		)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				p.requestId
					? eq(workInteractionResponses.interactionId, p.requestId)
					: undefined,
				p.workItemId
					? eq(workInteractions.workItemId, p.workItemId)
					: undefined,
				p.responderType
					? eq(workInteractionResponses.responderType, p.responderType)
					: undefined,
				p.after
					? sql`(${workInteractionResponses.respondedAt}>${p.after.at} OR (${workInteractionResponses.respondedAt}=${p.after.at} AND ${workInteractionResponses.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(
			asc(workInteractionResponses.respondedAt),
			asc(workInteractionResponses.id),
		)
		.limit(p.limit);
}

/** Newest response position in the org, used to poll "from now". */
export async function getLatestWorkInteractionResponsePosition(
	db: DbQueryClient,
	orgId: string,
): Promise<{ at: string; id: string } | null> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const [row] = await db
		.select({
			at: workInteractionResponses.respondedAt,
			id: workInteractionResponses.id,
		})
		.from(workInteractionResponses)
		.where(eq(workInteractionResponses.orgId, orgId))
		.orderBy(
			desc(workInteractionResponses.respondedAt),
			desc(workInteractionResponses.id),
		)
		.limit(1);
	return row ?? null;
}
