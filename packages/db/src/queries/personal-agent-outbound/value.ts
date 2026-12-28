import type { PersonalAgentEnrollment } from "@tedix/api-contract/schemas/personal-agent-inbound";
import { and, eq, exists, gte, lt, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import { directUserAnswer, jsonRead } from "./predicates";
import { workEvents, workItems } from "../../schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";

/** Captured-finding cohort, exact [start,end) window; each external key contributes once. */
export async function getPersonalAgentValue(
	db: DbQueryClient,
	e: PersonalAgentEnrollment,
	start: string,
	end: string,
) {
	const w = alias(workItems, "w");
	const o = alias(workEvents, "o");
	const i = alias(workInteractions, "i");
	const r = alias(workInteractionResponses, "r");
	const cohort = db.$with("cohort").as(
		db
			.select({
				id: sql<string>`min(${w.id})`.as("id"),
				kind: sql<
					string | null
				>`(array_agg(${jsonRead(w.provenance, ["personalAgentContribution", "kind"])} ORDER BY ${w.id}))[1]`.as(
					"kind",
				),
			})
			.from(w)
			.where(
				and(
					eq(w.orgId, e.orgId),
					sql`${jsonRead(w.provenance, ["personalAgentContribution", "sourceAgentId"])}=${e.id}`,
					sql`${jsonRead(w.provenance, ["personalAgentContribution", "representedUserId"])}=${e.representedUserId}`,
					gte(w.createdAt, start),
					lt(w.createdAt, end),
				),
			)
			.groupBy(
				jsonRead(w.provenance, [
					"personalAgentContribution",
					"externalFindingId",
				]),
			),
	);
	const outcomes = db.$with("outcomes").as(
		db
			.select({
				id: sql<string>`${o.id}`.as("id"),
				payload: sql<string>`${o.payload}`.as("payload"),
			})
			.from(o)
			.innerJoin(cohort, eq(cohort.id, o.workItemId))
			.where(
				and(
					eq(o.orgId, e.orgId),
					eq(o.eventType, "personal_agent.outcome_recorded"),
					lt(o.occurredAt, end),
				),
			),
	);
	const count = sql<number>`count(*)`.mapWith(Number);
	const proposals = (...extra: SQL[]) =>
		db
			.select({ n: count })
			.from(cohort)
			.where(and(eq(cohort.kind, "proposal"), ...extra));
	const outcomesInState = (state: string) =>
		db
			.select({ n: count })
			.from(outcomes)
			.where(
				sql`${jsonRead(outcomes.payload, ["execution", "state"])}=${state}`,
			);
	const a = alias(workEvents, "a");
	const acknowledgements = (selection: SQL<number>) =>
		db
			.select({ n: selection })
			.from(a)
			.innerJoin(outcomes, sql`${a.id}=${outcomes.id} || ':ack'`)
			.where(and(eq(a.orgId, e.orgId), lt(a.occurredAt, end)));
	const d = alias(workEvents, "d");
	const deckCard = and(
		eq(i.orgId, e.orgId),
		eq(i.workItemId, cohort.id),
		eq(i.targetType, "user"),
		eq(i.targetId, e.representedUserId),
		sql`${jsonRead(i.metadata, ["source"])}='personal-agent-inbound'`,
		sql`${jsonRead(i.metadata, ["decisionDeck"])} IS NOT NULL`,
		lt(i.createdAt, end),
	);
	// A grouped CTE has no natural single row, so the aggregate over cohort
	// supplies it; every other count is a scalar subquery as before.
	const [row] = await db
		.with(cohort, outcomes)
		.select({
			findings: count.as("findings"),
			decisionFindings: sql<number>`${proposals()}`
				.mapWith(Number)
				.as("decisionFindings"),
			decisionCards: sql<number>`${proposals(
				exists(
					db
						.select({ one: sql`1` })
						.from(i)
						.where(deckCard),
				),
			)}`
				.mapWith(Number)
				.as("decisionCards"),
			fyiFindings: sql<number>`${db
				.select({ n: count })
				.from(cohort)
				.where(eq(cohort.kind, "fyi"))}`
				.mapWith(Number)
				.as("fyiFindings"),
			decidedFromCard: sql<number>`${proposals(
				exists(
					db
						.select({ one: sql`1` })
						.from(i)
						.innerJoin(r, and(eq(r.orgId, i.orgId), eq(r.interactionId, i.id)))
						.where(
							and(
								deckCard,
								directUserAnswer(e.representedUserId),
								lt(r.respondedAt, end),
								sql`${jsonRead(r.metadata, ["cardAction"])} IS NOT NULL`,
							),
						),
				),
			)}`
				.mapWith(Number)
				.as("decidedFromCard"),
			outcomes: sql<number>`${db.select({ n: count }).from(outcomes)}`
				.mapWith(Number)
				.as("outcomes"),
			verifiedOutcomes: sql<number>`${outcomesInState("verified")}`
				.mapWith(Number)
				.as("verifiedOutcomes"),
			corroboratedOutcomes: sql<number>`${outcomesInState("corroborated")}`
				.mapWith(Number)
				.as("corroboratedOutcomes"),
			emailsSent: sql<number>`${db
				.select({ n: count })
				.from(d)
				.innerJoin(outcomes, sql`${d.id}=${outcomes.id} || ':email'`)
				.where(
					and(
						eq(d.orgId, e.orgId),
						sql`${jsonRead(d.payload, ["status"])}='sent'`,
						lt(d.occurredAt, end),
					),
				)}`
				.mapWith(Number)
				.as("emailsSent"),
			acknowledgedOutcomes: sql<number>`${acknowledgements(count)}`
				.mapWith(Number)
				.as("acknowledgedOutcomes"),
			agentReportedReminderRetirements: sql<number>`${acknowledgements(
				sql<number>`count(DISTINCT ${jsonRead(a.payload, ["reminderId"])})`,
			)}`
				.mapWith(Number)
				.as("agentReportedReminderRetirements"),
		})
		.from(cohort);
	return row!;
}
