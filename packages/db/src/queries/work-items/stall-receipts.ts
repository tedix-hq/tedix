import { and, desc, eq, gt, gte, isNull, lt, ne, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { learningInteractionEvents as d1LearningInteractionEvents } from "../../schema/learning-feedback";
import { learningImprovementProposals as d1LearningImprovementProposals } from "../../schema/learning-feedback-measurements";
import {
	workInteractionAttention as d1WorkInteractionAttention,
	workInteractions as d1WorkInteractions,
} from "../../schema/work-interactions";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { type ContinuityScope, stallAlias } from "./stall-recovery";

/** Count canonical completed Work, not model turns or heartbeat traffic. */
export async function countContinuityResults(
	db: DbQueryClient,
	scope: Pick<ContinuityScope, "orgId" | "kind" | "id">,
	start: string,
	end: string,
): Promise<number> {
	const workItems = coreTable(db, d1WorkItems);
	const [row] = await db
		.select({ count: sql<number>`count(*)`.as("count") })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, scope.orgId),
				eq(workItems.disposition, "completed"),
				gte(workItems.completedAt, start),
				lt(workItems.completedAt, end),
				or(
					and(
						sql`${scope.kind} = 'project'`,
						eq(workItems.projectId, scope.id),
					),
					and(
						sql`${scope.kind} = 'objective'`,
						eq(workItems.objectiveId, scope.id),
					),
				),
			),
		);
	return Number(row?.count ?? 0);
}

/** One project's Work landed in [start, end) and Work still open now. */
export async function countProjectLandedAndOpen(
	db: DbQueryClient,
	p: { orgId: string; projectId: string; start: string; end: string },
): Promise<{ landed: number; open: number }> {
	const workItems = coreTable(db, d1WorkItems);
	const [row] = await db
		.select({
			landed:
				sql<number>`coalesce(sum(CASE WHEN ${workItems.landedAt} >= ${p.start} AND ${workItems.landedAt} < ${p.end} THEN 1 ELSE 0 END), 0)`.as(
					"landed_count",
				),
			open: sql<number>`coalesce(sum(CASE WHEN ${workItems.disposition} IN ('proposed', 'accepted') THEN 1 ELSE 0 END), 0)`.as(
				"open_count",
			),
		})
		.from(workItems)
		.where(
			and(eq(workItems.orgId, p.orgId), eq(workItems.projectId, p.projectId)),
		);
	return { landed: Number(row?.landed ?? 0), open: Number(row?.open ?? 0) };
}

export async function getStallReceipt(
	db: DbQueryClient,
	orgId: string,
	clientEventId: string,
) {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const [row] = await db
		.select({ occurredAt: learningInteractionEvents.occurredAt })
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, orgId),
				eq(learningInteractionEvents.clientEventId, clientEventId),
				eq(learningInteractionEvents.surface, "stall_recovery"),
				eq(learningInteractionEvents.eventKind, "delivered"),
				eq(learningInteractionEvents.actorType, "service"),
				eq(learningInteractionEvents.actorId, "stall-recovery"),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Latest accepted recovery per scope, with one bound candidate set. */
export async function listStallReceipts(
	db: DbQueryClient,
	orgId: string,
	keys: string[],
	environment: string,
) {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	if (!keys.length) return [];

	const target = sql<string>`${learningInteractionEvents.targetType} || ':' || ${learningInteractionEvents.targetId}`;
	const receipts = db.$with("receipts").as(
		db
			.select({
				key: target.as("key"),
				requestKey: sql<string>`${learningInteractionEvents.clientEventId}`.as(
					"requestKey",
				),
				tediId: sql<string | null>`${learningInteractionEvents.tediId}`.as(
					"tediId",
				),
				occurredAt: sql<string>`${learningInteractionEvents.occurredAt}`.as(
					"occurredAt",
				),
				position:
					sql<number>`row_number() OVER (PARTITION BY ${learningInteractionEvents.targetType}, ${learningInteractionEvents.targetId} ORDER BY ${learningInteractionEvents.occurredAt} DESC, ${learningInteractionEvents.id} DESC)`.as(
						"position",
					),
			})
			.from(learningInteractionEvents)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, orgId),
					eq(learningInteractionEvents.surface, "stall_recovery"),
					eq(learningInteractionEvents.eventKind, "delivered"),
					sql`${jsonRead(db, learningInteractionEvents.metadata, ["environment"])} = ${environment}`,
					eq(learningInteractionEvents.actorType, "service"),
					eq(learningInteractionEvents.actorId, "stall-recovery"),
					anyIds(db, target, keys),
				),
			),
	);
	return db
		.with(receipts)
		.select({
			key: receipts.key,
			requestKey: receipts.requestKey,
			tediId: receipts.tediId,
			occurredAt: receipts.occurredAt,
		})
		.from(receipts)
		.where(eq(receipts.position, 1));
}

export async function hasContinuityFix(
	db: DbQueryClient,
	orgId: string,
	issueKey: string,
) {
	const learningImprovementProposals = coreTable(
		db,
		d1LearningImprovementProposals,
	);
	const [row] = await db
		.select({ id: learningImprovementProposals.id })
		.from(learningImprovementProposals)
		.where(
			and(
				eq(learningImprovementProposals.organizationId, orgId),
				eq(learningImprovementProposals.clientProposalId, issueKey),
			),
		)
		.limit(1);
	return !!row;
}

/** Only the viewer's explicit open decisions; never another person's session capture. */
export async function listContinuityHumanAsks(
	db: DbQueryClient,
	orgId: string,
	userId: string,
	now: string,
) {
	const workInteractionAttention = coreTable(db, d1WorkInteractionAttention);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const workItems = coreTable(db, d1WorkItems);
	const i = stallAlias(db, workInteractions, "i");
	const w = stallAlias(db, workItems, "w");
	const a = stallAlias(db, workInteractionAttention, "a");
	return db
		.select({
			id: i.id,
			need: sql<string>`coalesce(${a.need}, ${jsonRead(db, i.metadata, ["reason"])}, ${i.subject})`.as(
				"need",
			),
			projectId: sql<
				string | null
			>`coalesce(${i.projectId}, ${w.projectId})`.as("projectId"),
			objectiveId: sql<string | null>`${w.objectiveId}`.as("objectiveId"),
			creatorId: sql<string>`${i.creatorId}`.as("creatorId"),
		})
		.from(i)
		.leftJoin(w, and(eq(w.id, i.workItemId), eq(w.orgId, i.orgId)))
		.leftJoin(a, and(eq(a.orgId, i.orgId), eq(a.interactionId, i.id)))
		.where(
			and(
				eq(i.orgId, orgId),
				eq(i.targetType, "user"),
				eq(i.targetId, userId),
				eq(i.status, "open"),
				or(isNull(i.expiresAt), gt(i.expiresAt, now)),
				eq(i.creatorType, "tedi"),
				coreStore(db) === "d1"
					? sql`${a.kind} IS NOT 'fyi'`
					: sql`${a.kind} IS DISTINCT FROM 'fyi'`,
				or(
					ne(i.kind, "coordination"),
					and(eq(a.kind, "needs_you"), sql`length(trim(${a.need})) > 0`),
				),
			),
		)
		.orderBy(i.createdAt, i.id)
		.limit(200);
}

/** Native detector incidents, independent of user/tedi feedback on the same issue. */
export async function listStallIncidents(
	db: DbQueryClient,
	orgId: string,
	issueKey: string,
) {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	return db
		.select({ id: learningInteractionEvents.id })
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, orgId),
				eq(learningInteractionEvents.issueKey, issueKey),
				eq(learningInteractionEvents.surface, "stall_recovery"),
				eq(learningInteractionEvents.eventKind, "retried"),
				eq(learningInteractionEvents.actorType, "service"),
				eq(learningInteractionEvents.actorId, "stall-recovery"),
			),
		)
		.orderBy(
			desc(learningInteractionEvents.occurredAt),
			desc(learningInteractionEvents.id),
		)
		.limit(3);
}
