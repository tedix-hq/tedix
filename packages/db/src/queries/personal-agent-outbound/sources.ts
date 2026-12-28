import { and, asc, eq, gt, inArray, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import {
	currentConfirmationEvent,
	observationEvent,
} from "../work-items/observation-ledger";
import {
	directUserAnswer,
	ENROLLMENT_NAMESPACE,
	enrollmentActive,
	jsonRead,
	jsonText,
} from "./predicates";
import { booleanValue } from "../../core-store/pg-sql";
import { userConfigs } from "../../schema-pg/tables/organizations";
import {
	workEvents,
	workEvidence,
	workItems,
} from "../../schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";

export interface PersonalAgentOutcomeSource {
	orgId: string;
	userId: string;
	enrollment: string;
	contribution: string;
	workItemId: string;
	interactionId: string;
	responseId: string;
	body: string;
	metadata: string;
	decidedAt: string;
	sourceVersion: number;
	verificationId: string | null;
	evidenceId: string | null;
	evidenceUri: string | null;
	evidenceVersion: string | null;
	observationSource: string | null;
	observerType: string | null;
	observerId: string | null;
	observationState: string | null;
	observedAt: string | null;
	sourceKey: string;
}

/** Existing response/observation event ledgers are the backlog; no second queue. */
export function listPersonalAgentOutcomeSources(
	db: DbQueryClient,
	limit = 50,
): Promise<PersonalAgentOutcomeSource[]> {
	const w = alias(workItems, "w");
	const cfg = alias(userConfigs, "cfg");
	const i = alias(workInteractions, "i");
	const r = alias(workInteractionResponses, "r");
	const o = alias(workEvents, "o");
	const v = alias(workEvents, "v");
	const e = alias(workEvidence, "e");
	const c = alias(workEvents, "c");
	const enrolledOrgs = db
		.select({ orgId: jsonRead(cfg.value, ["orgId"]).as("org_id") })
		.from(cfg)
		.where(
			and(eq(cfg.namespace, ENROLLMENT_NAMESPACE), enrollmentActive(cfg.value)),
		);
	const observations = db.$with("observations").as(
		db
			.select({
				id: sql<string>`${jsonRead(v.payload, ["record", "id"])}`.as("id"),
				orgId: sql<string>`${v.orgId}`.as("org_id"),
				workItemId: sql<string>`${v.workItemId}`.as("work_item_id"),
				evidenceId: sql<
					string | null
				>`${jsonRead(v.payload, ["record", "evidenceId"])}`.as("evidence_id"),
				evidenceUri: sql<string | null>`${e.uri}`.as("evidence_uri"),
				evidenceVersion: sql<string | null>`cast(${e.version} AS TEXT)`.as(
					"evidence_version",
				),
				observationSource:
					sql<string>`${jsonRead(v.payload, ["record", "source"])}`.as(
						"observation_source",
					),
				observerType:
					sql<string>`${jsonRead(v.payload, ["record", "verifierType"])}`.as(
						"observer_type",
					),
				observerId:
					sql<string>`${jsonRead(v.payload, ["record", "verifierId"])}`.as(
						"observer_id",
					),
				observationState:
					sql<string>`CASE WHEN ${jsonRead(v.payload, ["record", "matchesClaim"], "boolean")}=${booleanValue(false)} THEN 'contradicted'
				 WHEN ${e.version}=1 OR ${jsonRead(v.payload, ["record", "claimed", "evidenceVersion"])}=cast(${e.version} AS TEXT) THEN 'verified' ELSE 'unverified' END`.as(
						"observation_state",
					),
				matchesClaim:
					sql<number>`CASE WHEN ${jsonRead(v.payload, ["record", "matchesClaim"], "boolean")}=${booleanValue(true)} THEN 1 ELSE 0 END`.as(
						"matches_claim",
					),
				deliveryRevision: sql<string | null>`NULL`.as("delivery_revision"),
				observedAt:
					sql<string>`${jsonRead(v.payload, ["record", "observedAt"])}`.as(
						"observed_at",
					),
			})
			.from(v)
			.innerJoin(
				e,
				and(
					eq(e.orgId, v.orgId),
					sql`${e.id}=${jsonRead(v.payload, ["record", "evidenceId"])}`,
					eq(e.workItemId, v.workItemId),
				),
			)
			.where(
				and(
					// bound-params: SQL subquery; enrollment rows add no bound parameters.
					inArray(v.orgId, enrolledOrgs),
					observationEvent(db, v, "verification"),
				),
			)
			.unionAll(
				db
					.select({
						id: sql<string>`${jsonRead(c.payload, ["record", "id"])}`.as("id"),
						orgId: sql<string>`${c.orgId}`.as("org_id"),
						workItemId: sql<string>`${c.workItemId}`.as("work_item_id"),
						evidenceId: sql<string | null>`NULL`.as("evidence_id"),
						evidenceUri: sql<
							string | null
						>`${jsonRead(c.payload, ["record", "evidenceRef"])}`.as(
							"evidence_uri",
						),
						evidenceVersion: sql<
							string | null
						>`${jsonRead(c.payload, ["record", "occurredAt"])}`.as(
							"evidence_version",
						),
						observationSource: sql<string>`'work_confirmation'`.as(
							"observation_source",
						),
						observerType:
							sql<string>`${jsonRead(c.payload, ["record", "principalType"])}`.as(
								"observer_type",
							),
						observerId:
							sql<string>`${jsonRead(c.payload, ["record", "principalId"])}`.as(
								"observer_id",
							),
						observationState:
							sql<string>`CASE WHEN ${jsonRead(c.payload, ["record", "stance"])}='corroborates' THEN 'corroborated' ELSE 'contradicted' END`.as(
								"observation_state",
							),
						matchesClaim:
							sql<number>`CASE WHEN ${jsonRead(c.payload, ["record", "stance"])}='corroborates' THEN 1 ELSE 0 END`.as(
								"matches_claim",
							),
						deliveryRevision: sql<
							string | null
						>`${jsonRead(c.payload, ["deliveryRevision"])}`.as(
							"delivery_revision",
						),
						observedAt:
							sql<string>`${jsonRead(c.payload, ["record", "occurredAt"])}`.as(
								"observed_at",
							),
					})
					.from(c)
					.where(
						and(
							// bound-params: SQL subquery; enrollment rows add no bound parameters.
							inArray(c.orgId, enrolledOrgs),
							currentConfirmationEvent(db, c),
						),
					),
			),
	);
	const newer = alias(workInteractionResponses, "newer");
	const observationKey = sql`coalesce(${observations.id} || ':' || ${observations.observedAt} || ':' || ${observations.matchesClaim} || ':' || ${observations.evidenceVersion} || coalesce(':' || ${observations.deliveryRevision}, ''),'decision')`;
	return db
		.with(observations)
		.select({
			orgId: sql<string>`${w.orgId}`.as("orgId"),
			userId: sql<string>`${cfg.userId}`.as("userId"),
			enrollment: jsonText(cfg.value).as("enrollment"),
			contribution: jsonText(
				jsonRead(w.provenance, ["personalAgentContribution"], "json"),
			).as("contribution"),
			workItemId: sql<string>`${w.id}`.as("workItemId"),
			interactionId: sql<string>`${i.id}`.as("interactionId"),
			responseId: sql<string>`${r.id}`.as("responseId"),
			body: sql<string>`${r.body}`.as("body"),
			metadata: jsonText(r.metadata).as("metadata"),
			decidedAt: sql<string>`${r.respondedAt}`.as("decidedAt"),
			sourceVersion: sql<number>`${r.resolvedRequestVersion}`
				.mapWith(Number)
				.as("sourceVersion"),
			verificationId: sql<string | null>`${observations.id}`.as(
				"verificationId",
			),
			evidenceId: sql<string | null>`${observations.evidenceId}`.as(
				"evidenceId",
			),
			evidenceUri: sql<string | null>`${observations.evidenceUri}`.as(
				"evidenceUri",
			),
			evidenceVersion: sql<string | null>`${observations.evidenceVersion}`.as(
				"evidenceVersion",
			),
			observationSource: sql<
				string | null
			>`${observations.observationSource}`.as("observationSource"),
			observerType: sql<string | null>`${observations.observerType}`.as(
				"observerType",
			),
			observerId: sql<string | null>`${observations.observerId}`.as(
				"observerId",
			),
			observationState: sql<string | null>`${observations.observationState}`.as(
				"observationState",
			),
			observedAt: sql<string | null>`${observations.observedAt}`.as(
				"observedAt",
			),
			sourceKey: sql<string>`(${r.id} || ':' || ${observationKey})`.as(
				"sourceKey",
			),
		})
		.from(w)
		.innerJoin(
			cfg,
			and(
				eq(cfg.namespace, ENROLLMENT_NAMESPACE),
				sql`${cfg.userId}=${jsonRead(w.provenance, ["personalAgentContribution", "representedUserId"])}`,
				sql`${cfg.key}=${w.orgId} || ':' || ${jsonRead(w.provenance, ["personalAgentContribution", "sourceAgentId"])}`,
				enrollmentActive(cfg.value),
			),
		)
		.innerJoin(
			i,
			and(
				eq(i.orgId, w.orgId),
				eq(i.workItemId, w.id),
				eq(i.targetType, "user"),
				eq(i.targetId, cfg.userId),
				sql`${jsonRead(i.metadata, ["source"])}='personal-agent-inbound'`,
			),
		)
		.innerJoin(
			r,
			and(
				eq(r.orgId, i.orgId),
				eq(r.interactionId, i.id),
				directUserAnswer(cfg.userId),
			),
		)
		.leftJoin(
			observations,
			and(eq(observations.orgId, w.orgId), eq(observations.workItemId, w.id)),
		)
		.where(
			and(
				sql`${jsonRead(cfg.value, ["orgId"])}=${w.orgId}`,
				sql`${jsonRead(cfg.value, ["representedUserId"])}=${cfg.userId}`,
				notExists(
					db
						.select({ one: sql`1` })
						.from(newer)
						.where(
							and(
								eq(newer.orgId, r.orgId),
								eq(newer.interactionId, r.interactionId),
								eq(newer.responderType, "user"),
								eq(newer.responderId, r.responderId),
								eq(newer.resolvesRequest, true),
								gt(newer.resolvedRequestVersion, r.resolvedRequestVersion),
							),
						),
				),
				notExists(
					db
						.select({ one: sql`1` })
						.from(o)
						.where(
							and(
								eq(o.orgId, w.orgId),
								sql`${o.id}='pa-outcome:' || ${r.id} || ':' || ${observationKey}`,
							),
						),
				),
			),
		)
		.orderBy(
			asc(r.respondedAt),
			asc(r.id),
			asc(observations.observedAt),
			asc(observations.id),
		)
		.limit(limit);
}
