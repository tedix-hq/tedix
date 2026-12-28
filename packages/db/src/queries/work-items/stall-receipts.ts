import { alias } from "drizzle-orm/pg-core";
import { anyIds, jsonRead } from "../../core-store/pg-sql";
import {
	learningImprovementProposals,
	learningInteractionEvents,
} from "../../schema-pg/tables/evaluations";
import { workItems } from "../../schema-pg/tables/work";
import {
	workInteractionAttention,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import {
	and,
	desc,
	eq,
	gt,
	gte,
	isNull,
	lt,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type ContinuityScope } from "./stall-recovery";

function continuityResultCount(
	db: DbQueryClient,
	scope: Record<"orgId" | "kind" | "id", string | SQL>,
	start: string | SQL,
	end: string | SQL,
) {
	return db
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
}

/** Count canonical completed Work, not model turns or heartbeat traffic. */
export async function countContinuityResults(
	db: DbQueryClient,
	scope: Pick<ContinuityScope, "orgId" | "kind" | "id">,
	start: string,
	end: string,
): Promise<number> {
	const [row] = await continuityResultCount(db, scope, start, end);
	return Number(row?.count ?? 0);
}

export async function countContinuityPageResults(
	db: DbQueryClient,
	windows: (Pick<ContinuityScope, "orgId" | "kind" | "id"> & {
		start: string;
		end: string;
	})[],
): Promise<number[]> {
	if (!windows.length) return [];
	const count = continuityResultCount(
		db,
		{ orgId: sql`w."orgId"`, kind: sql`w.kind`, id: sql`w.id` },
		sql`w."start"`,
		sql`w."end"`,
	);
	const rows = await db
		.select({ count: sql<number>`(${count})`.as("delivered_count") })
		.from(
			sql`ROWS FROM (jsonb_to_recordset(${JSON.stringify(windows)}::jsonb) AS ("orgId" text, kind text, id text, "start" text, "end" text)) WITH ORDINALITY AS w`,
		)
		.orderBy(sql`w.ordinality`);
	return rows.map((row) => Number(row.count));
}

/** One project's Work landed in [start, end) and Work still open now. */
export async function countProjectLandedAndOpen(
	db: DbQueryClient,
	p: { orgId: string; projectId: string; start: string; end: string },
): Promise<{ landed: number; open: number }> {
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

/** Latest accepted recovery per scope, optionally limited to a candidate set. */
export async function listStallReceipts(
	db: DbQueryClient,
	orgId: string,
	keys: string[] | undefined,
	environment: string,
) {
	if (keys?.length === 0) return [];
	return buildStallReceiptsStatement(db, orgId, keys, environment);
}

function buildStallReceiptsStatement(
	db: DbQueryClient,
	orgId: string,
	keys: string[] | undefined,
	environment: string,
) {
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
					sql`${jsonRead(learningInteractionEvents.metadata, ["environment"])} = ${environment}`,
					eq(learningInteractionEvents.actorType, "service"),
					eq(learningInteractionEvents.actorId, "stall-recovery"),
					keys ? anyIds(target, keys) : undefined,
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
function buildContinuityHumanAsksStatement(
	db: DbQueryClient,
	orgId: string,
	userId: string,
	now: string,
) {
	const i = alias(workInteractions, "i");
	const w = alias(workItems, "w");
	const a = alias(workInteractionAttention, "a");
	return db
		.select({
			id: i.id,
			need: sql<string>`coalesce(${a.need}, ${jsonRead(i.metadata, ["reason"])}, ${i.subject})`
				.mapWith(i.subject)
				.as("need"),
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
				sql`${a.kind} IS DISTINCT FROM 'fyi'`,
				or(
					ne(i.kind, "coordination"),
					and(eq(a.kind, "needs_you"), sql`length(trim(${a.need})) > 0`),
				),
			),
		)
		.orderBy(i.createdAt, i.id)
		.limit(200);
}

export function readAttentionContinuityInputs(
	db: DbQueryClient,
	orgId: string,
	userId: string,
	now: string,
	environment: string,
) {
	return db.batch([
		buildStallReceiptsStatement(db, orgId, undefined, environment),
		buildContinuityHumanAsksStatement(db, orgId, userId, now),
	]);
}

/** Native detector incidents, independent of user/tedi feedback on the same issue. */
export async function listStallIncidents(
	db: DbQueryClient,
	orgId: string,
	issueKey: string,
) {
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
