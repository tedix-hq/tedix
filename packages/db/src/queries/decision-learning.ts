import { and, asc, desc, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../core-store/dialect";
import {
	decisionExposures,
	decisionOutcomeLabels,
	learningInteractionEvents,
} from "../schema/learning-feedback";
import {
	workInteractions,
	workInteractionResponses,
} from "../schema/work-interactions";
import { workItems } from "../schema/work-items";
import { memoryFacts } from "../schema/memory-facts";
import type { DbQueryClient } from "../query-client";

export async function insertDecisionOutcomeLabel(
	db: DbQueryClient,
	row: typeof decisionOutcomeLabels.$inferInsert,
) {
	const labels = coreTable(db, decisionOutcomeLabels);
	const inserted = await db
		.insert(labels)
		.values(row)
		.onConflictDoNothing()
		.returning({ id: labels.id });
	return inserted.length > 0;
}
export async function listDueDecisionLabels(
	db: DbQueryClient,
	now: string,
	window: "day_1" | "day_7",
	limit = 50,
) {
	const milliseconds = window === "day_1" ? 86400000 : 604800000;
	const labels = coreTable(db, decisionOutcomeLabels);
	return db
		.select()
		.from(labels)
		.where(
			and(
				eq(labels.window, "immediate"),
				lte(
					labels.dueAt,
					new Date(Date.parse(now) - milliseconds).toISOString(),
				),
				gt(labels.expiresAt, now),
				sql`NOT EXISTS (SELECT 1 FROM decision_outcome_labels l WHERE l.id = (${labels.id} || ':' || ${window}))`,
			),
		)
		.orderBy(asc(labels.dueAt), asc(labels.id))
		.limit(limit);
}
/** Text timestamps hold both `YYYY-MM-DD HH:MM:SS` and ISO forms; normalize like SQLite datetime(). */
function decisionTimestamp(db: DbQueryClient, value: SQL) {
	return coreStore(db) === "postgres"
		? sql`CASE WHEN pg_input_is_valid(${value}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${value} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END) END`
		: sql`datetime(${value})`;
}

export async function getDecisionLabelEvidence(
	db: DbQueryClient,
	p: {
		organizationId: string;
		actorId: string;
		cardId: string;
		receiptId: string;
		exposureId: string;
		decidedAt: string;
		until: string;
	},
) {
	const exposures = coreTable(db, decisionExposures);
	const exposureRows = await db
		.select({ snapshot: exposures.snapshot })
		.from(exposures)
		.where(
			and(
				eq(exposures.organizationId, p.organizationId),
				eq(exposures.actorId, p.actorId),
				eq(exposures.cardId, p.cardId),
				eq(exposures.id, p.exposureId),
				sql`${exposures.occurredAt}<=${p.decidedAt}`,
			),
		)
		.orderBy(desc(exposures.occurredAt))
		.limit(1);
	const workItemId = exposureRows[0]?.snapshot.workItemId;
	const items = coreTable(db, workItems);
	const work = workItemId
		? await db
				.select({
					id: items.id,
					disposition: items.disposition,
					completedAt: items.completedAt,
				})
				.from(items)
				.where(and(eq(items.orgId, p.organizationId), eq(items.id, workItemId)))
				.limit(1)
		: [];
	const events = coreTable(db, learningInteractionEvents);
	const facts = coreTable(db, memoryFacts);
	const interactions = coreTable(db, workInteractions);
	const evidencePath = jsonRead(
		db,
		facts.metadata,
		["learningFeed", "evidenceEventIds"],
		"json",
	);
	const evidenceIds =
		coreStore(db) === "postgres"
			? sql`jsonb_array_elements_text(CASE WHEN jsonb_typeof(${evidencePath}) = 'array' THEN ${evidencePath} ELSE '[]'::jsonb END)`
			: sql`json_each(json_extract(${facts.metadata}, '$.learningFeed.evidenceEventIds'))`;
	const eventRows = await db
		.select({
			id: events.id,
			eventKind: events.eventKind,
			metadata: events.metadata,
		})
		.from(events)
		.where(
			and(
				eq(events.organizationId, p.organizationId),
				sql`(${events.scopeKind} <> 'personal' OR ${events.scopeId}=${p.actorId})`,
				sql`${events.occurredAt}>${p.decidedAt}`,
				lte(events.occurredAt, p.until),
				sql`(${events.targetId}=${p.cardId} OR ${events.targetId}=${workItemId ?? p.cardId} OR (${p.cardId} LIKE 'approval:%' AND ${events.targetId}=substr(${p.cardId},10)) OR ${jsonRead(db, events.metadata, ["correctsEventId"])} IN (SELECT id FROM learning_interaction_events le WHERE le.organization_id=${p.organizationId} AND le.client_event_id=('decision-capture:' || ${p.receiptId})))`,
				sql`${jsonRead(db, events.metadata, ["serverObserved"], "boolean")} = ${booleanValue(db, true)}`,
			),
		)
		.limit(50);
	const lessonRows = await db
		.select({ id: facts.id })
		.from(facts)
		.where(
			and(
				eq(facts.organizationId, p.organizationId),
				sql`(${jsonRead(db, facts.metadata, ["learningFeed", "ownerUserId"])}=${p.actorId} OR (${facts.tediId} IS NULL AND (coalesce(${facts.visibility},'private')<>'private' OR ${jsonRead(db, facts.metadata, ["learningFeed", "ownerUserId"])} IS NULL)))`,
				sql`${decisionTimestamp(db, sql`${facts.createdAt}`)}>${decisionTimestamp(db, sql`${p.decidedAt}`)}`,
				sql`${decisionTimestamp(db, sql`${facts.createdAt}`)}<=${decisionTimestamp(db, sql`${p.until}`)}`,
				sql`EXISTS (SELECT 1 FROM ${evidenceIds} e WHERE e.value IN (SELECT le.id FROM learning_interaction_events le WHERE le.organization_id=${p.organizationId} AND le.target_id=${p.cardId}))`,
			),
		)
		.limit(50);
	const followUps = workItemId
		? await db
				.select({ id: interactions.id })
				.from(interactions)
				.where(
					and(
						eq(interactions.orgId, p.organizationId),
						eq(interactions.targetId, p.actorId),
						eq(interactions.targetType, "user"),
						eq(interactions.workItemId, workItemId),
						sql`${interactions.createdAt}>${p.decidedAt}`,
						lte(interactions.createdAt, p.until),
					),
				)
				.limit(50)
		: [];
	return {
		work: work[0] ?? null,
		events: eventRows,
		lessons: lessonRows,
		followUps,
	};
}

export async function pruneDecisionInstrumentation(
	db: DbQueryClient,
	now: string,
) {
	const labels = coreTable(db, decisionOutcomeLabels);
	const exposures = coreTable(db, decisionExposures);
	await db.batch([
		db.delete(labels).where(lte(labels.expiresAt, now)),
		db.delete(exposures).where(lte(exposures.expiresAt, now)),
	]);
}

/** A deferral is timing feedback, never a negative approval outcome. */
export async function getDecisionDeferralTime(
	db: DbQueryClient,
	p: {
		organizationId: string;
		actorId: string;
		cardId: string;
		before: string;
	},
) {
	const events = coreTable(db, learningInteractionEvents);
	const eventRows = await db
		.select({ at: events.occurredAt })
		.from(events)
		.where(
			and(
				eq(events.organizationId, p.organizationId),
				eq(events.actorId, p.actorId),
				eq(events.targetId, p.cardId),
				eq(events.scopeKind, "personal"),
				eq(events.scopeId, p.actorId),
				sql`${jsonRead(db, events.metadata, ["decisionChoice"])}='later'`,
				lte(events.occurredAt, p.before),
			),
		)
		.orderBy(asc(events.occurredAt))
		.limit(1);
	const responses = coreTable(db, workInteractionResponses);
	const responseRows = await db
		.select({ at: responses.respondedAt })
		.from(responses)
		.where(
			and(
				eq(responses.orgId, p.organizationId),
				eq(responses.interactionId, p.cardId),
				eq(responses.responderId, p.actorId),
				eq(responses.responderType, "user"),
				sql`${jsonRead(db, responses.metadata, ["decisionChoice"])}='later'`,
				sql`${responses.respondedAt}<${p.before}`,
			),
		)
		.orderBy(asc(responses.respondedAt))
		.limit(1);
	return [...eventRows, ...responseRows].map((r) => r.at).sort()[0] ?? null;
}

/** Skip/Later is an authenticated browser report, separately identified from an action receipt. */
export async function listUnlabelledDecisionDeferrals(
	db: DbQueryClient,
	now: string,
	limit = 50,
) {
	const events = coreTable(db, learningInteractionEvents);
	const exposures = coreTable(db, decisionExposures);
	// CROSS JOIN fixes SQLite's loop order: scan feedback once, then look up
	// exposures by org/actor/card instead of rescanning a user's feedback for
	// every exposure. The output limit alone does not bound that join work.
	return db
		.select({
			exposureId: sql<string>`${exposures.id}`.as("exposure_id"),
			organizationId: exposures.organizationId,
			actorId: exposures.actorId,
			cardId: exposures.cardId,
			classId: exposures.classId,
			expiresAt: exposures.expiresAt,
			eventId: events.id,
			occurredAt: events.occurredAt,
		})
		.from(events)
		.crossJoin(exposures)
		.where(
			and(
				eq(events.organizationId, exposures.organizationId),
				eq(events.actorId, exposures.actorId),
				eq(events.scopeKind, "personal"),
				eq(events.scopeId, exposures.actorId),
				eq(events.targetId, exposures.cardId),
				eq(events.surface, "decision_deck"),
				sql`${jsonRead(db, events.metadata, ["decisionChoice"])}='later'`,
				sql`${events.occurredAt}>=${exposures.occurredAt}`,
				gt(exposures.expiresAt, now),
				sql`NOT EXISTS (SELECT 1 FROM decision_outcome_labels l WHERE l.id=(${events.organizationId} || ':' || ${events.id} || ':immediate'))`,
			),
		)
		.orderBy(asc(events.occurredAt), desc(exposures.occurredAt))
		.limit(limit);
}

export async function getDecisionExposure(
	db: DbQueryClient,
	p: { organizationId: string; actorId: string; id: string },
) {
	const exposures = coreTable(db, decisionExposures);
	const [row] = await db
		.select()
		.from(exposures)
		.where(
			and(
				eq(exposures.organizationId, p.organizationId),
				eq(exposures.actorId, p.actorId),
				eq(exposures.id, p.id),
			),
		)
		.limit(1);
	return row ?? null;
}
