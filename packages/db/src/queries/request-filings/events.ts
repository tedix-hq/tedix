import { and, desc, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { agentSessionRequests as schemaAgentSessionRequests } from "../../schema/agent-session-requests";
import { learningInteractionEvents as schemaLearningInteractionEvents } from "../../schema/learning-feedback";
import type { AgentSessionRequestOwner } from "../agent-session-requests";
import { FILING_SURFACE, ledgerOwner, metadataFlag } from "./filing-sql";

/** Private examples never cross either the organization or the ledger owner. */
export async function listRequestFilings(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
) {
	const learningInteractionEvents = coreTable(
		db,
		schemaLearningInteractionEvents,
	);
	return db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, owner.organizationId),
				sql`${ledgerOwner(db, learningInteractionEvents.metadata)} = ${owner.userId}`,
				eq(learningInteractionEvents.surface, FILING_SURFACE),
			),
		)
		.orderBy(
			desc(learningInteractionEvents.occurredAt),
			desc(learningInteractionEvents.id),
		)
		.limit(201);
}

/** Cohort rate: this week's auto-filings that were subsequently corrected. */
export async function weeklyFilingDigest(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	now: string,
) {
	const learningInteractionEvents = coreTable(
		db,
		schemaLearningInteractionEvents,
	);
	const since = new Date(Date.parse(now) - 7 * 86400000).toISOString();
	const [counts] = await db
		.select({
			total: sql<number>`count(*)`.mapWith(Number),
			corrected:
				sql<number>`coalesce(sum(case when exists (select 1 from learning_interaction_events c where c.organization_id = ${owner.organizationId} and ${ledgerOwner(db, sql`c.metadata`)} = ${owner.userId} and c.surface = ${FILING_SURFACE} and c.event_kind = 'edited' and c.target_id = "learning_interaction_events"."target_id" and c.occurred_at >= "learning_interaction_events"."occurred_at" and c.occurred_at <= ${now}) then 1 else 0 end), 0)`.mapWith(
					Number,
				),
		})
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, owner.organizationId),
				sql`${ledgerOwner(db, learningInteractionEvents.metadata)} = ${owner.userId}`,
				eq(learningInteractionEvents.surface, FILING_SURFACE),
				eq(learningInteractionEvents.eventKind, "accepted"),
				sql`${learningInteractionEvents.occurredAt} >= ${since}`,
				sql`${learningInteractionEvents.occurredAt} <= ${now}`,
			),
		);
	const total = counts?.total ?? 0;
	const corrected = counts?.corrected ?? 0;
	return {
		since,
		total,
		corrected,
		correctionRate: total ? corrected / total : null,
	};
}

/** Durable repair after a filing committed but proposed Work creation was interrupted. */
export async function pendingFilingWork(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	minimumConfidence: number,
) {
	const agentSessionRequests = coreTable(db, schemaAgentSessionRequests);
	const learningInteractionEvents = coreTable(
		db,
		schemaLearningInteractionEvents,
	);
	return db
		.select({
			request: agentSessionRequests,
			metadata: learningInteractionEvents.metadata,
		})
		.from(agentSessionRequests)
		.innerJoin(
			learningInteractionEvents,
			and(
				eq(learningInteractionEvents.organizationId, owner.organizationId),
				sql`${ledgerOwner(db, learningInteractionEvents.metadata)} = ${owner.userId}`,
				eq(learningInteractionEvents.targetId, agentSessionRequests.id),
				eq(learningInteractionEvents.surface, FILING_SURFACE),
				eq(learningInteractionEvents.eventKind, "accepted"),
			),
		)
		.where(
			and(
				eq(agentSessionRequests.organizationId, owner.organizationId),
				eq(agentSessionRequests.userId, owner.userId),
				sql`${agentSessionRequests.projectId} is not null`,
				sql`${agentSessionRequests.status} not in ('done', 'cancelled')`,
				metadataFlag(db, learningInteractionEvents.metadata, "actionable"),
				sql`${jsonRead(db, learningInteractionEvents.metadata, ["confidence"], "number")} >= ${minimumConfidence}`,
				sql`${jsonRead(db, learningInteractionEvents.metadata, ["workItemId"])} is null`,
				sql`not exists (select 1 from work_items w where w.org_id = ${owner.organizationId} and w.source_intent_id = 'request-filing:' || ${agentSessionRequests.id})`,
			),
		)
		.limit(200);
}

export async function pendingFilingLessons(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
) {
	const learningInteractionEvents = coreTable(
		db,
		schemaLearningInteractionEvents,
	);
	return db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, owner.organizationId),
				sql`${ledgerOwner(db, learningInteractionEvents.metadata)} = ${owner.userId}`,
				eq(learningInteractionEvents.surface, FILING_SURFACE),
				eq(learningInteractionEvents.eventKind, "edited"),
				sql`not exists (select 1 from learning_improvement_proposals p where p.organization_id = ${owner.organizationId} and p.client_proposal_id = 'filing:' || ${learningInteractionEvents.id})`,
			),
		)
		.limit(50);
}

/** Only examples explicitly shared by an opted-in owner teach other members. */
export async function listSharedFilingExamples(
	db: DbQueryClient,
	orgId: string,
) {
	const learningInteractionEvents = coreTable(
		db,
		schemaLearningInteractionEvents,
	);
	return db
		.select()
		.from(learningInteractionEvents)
		.where(
			and(
				eq(learningInteractionEvents.organizationId, orgId),
				eq(learningInteractionEvents.surface, FILING_SURFACE),
				eq(learningInteractionEvents.eventKind, "edited"),
				eq(learningInteractionEvents.scopeKind, "project"),
			),
		)
		.orderBy(desc(learningInteractionEvents.occurredAt))
		.limit(40);
}
