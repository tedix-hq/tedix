/**
 * Puts facts and decisions saved from the memory graph back in the canonical store. Every
 * write here is an insert that leaves an existing row alone.
 */

import type { RelationType } from "@tedix/api-contract/schemas/memory-graph";
import { and, eq, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { RationaleOutcomeStatus } from "@tedix/api-contract/constants/enums";
import type {
	FactPriority,
	FactVisibility,
} from "../../schema/memory-fact-policy";
import { anyIds } from "../../core-store/pg-sql";
import {
	memoryDomains,
	memoryEdgeOrgCounts,
	memoryEdges,
	memoryFactOrgCounts,
	memoryFacts,
} from "../../schema-pg/tables/memory";
import { tediRationaleRecords, tedis } from "../../schema-pg/tables/tedis";

/**
 * What an inserted fact gets for the fields the graph never stored. These are
 * the schema defaults, so the fact counts as evidence and never as an
 * instruction, and visibility alone decides who can read it. `validFrom` is
 * the exception: its default is the time of the insert, which would make an old
 * fact win over a newer one that contradicts it. Without a value, readers use
 * the original creation date.
 */
export const FIELDS_NOT_IN_GRAPH = {
	source: "memory-graph-recovery:2026-11-06",
	sourceHash: null,
	topicKey: null,
	memoryScope: "tedi",
	usePolicy: "can_use_as_evidence",
	reviewStatus: "pending",
	status: "active",
	metadata: null,
	validFrom: null,
} as const satisfies Partial<typeof memoryFacts.$inferInsert>;

export type RecoveredFact = {
	id: string;
	tediId: string | null;
	domainId: string | null;
	content: string;
	summary: string | null;
	factType: string;
	confidence: number;
	validTo: string | null;
	archivedAt: string | null;
	priority: FactPriority | null;
	visibility: FactVisibility;
	accessCount: number;
	usageCount: number;
	createdAt: string | null;
	updatedAt: string | null;
};

export type RecoveredLink = {
	id: string;
	sourceFactId: string;
	targetFactId: string;
	relationType: RelationType;
	strength: number;
	context: string | null;
	createdAt: string | null;
};

function selectTotals(db: DbClient, organizationId: string) {
	return db.all<{ facts: number; links: number }>(sql`
		SELECT
			coalesce((SELECT ${memoryFactOrgCounts.total} FROM ${memoryFactOrgCounts}
				WHERE ${memoryFactOrgCounts.organizationId} = ${organizationId}), 0)::int AS facts,
			coalesce((SELECT ${memoryEdgeOrgCounts.total} FROM ${memoryEdgeOrgCounts}
				WHERE ${memoryEdgeOrgCounts.organizationId} = ${organizationId}), 0)::int AS links`);
}

/** Everything a restore checks its saved facts and links against. */
export async function readFactRecoveryState(
	db: DbClient,
	input: {
		organizationId: string;
		factIds: string[];
		tediIds: string[];
		domainIds: string[];
		links: RecoveredLink[];
	},
) {
	const { organizationId, links } = input;
	const [facts, owners, domains, edges, totals] = await db.batch([
		// Fact ids are unique across organizations, so this reads all of them and
		// only says whether each one belongs here.
		db
			.select({
				id: memoryFacts.id,
				inOrganization:
					sql<boolean>`${memoryFacts.organizationId} = ${organizationId}`.as(
						"in_organization",
					),
			})
			.from(memoryFacts)
			.where(anyIds(memoryFacts.id, input.factIds)),
		db
			.select({ id: tedis.id })
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, organizationId),
					anyIds(tedis.id, input.tediIds),
				),
			),
		db
			.select({ id: memoryDomains.id })
			.from(memoryDomains)
			.where(
				and(
					eq(memoryDomains.organizationId, organizationId),
					anyIds(memoryDomains.id, input.domainIds),
				),
			),
		db
			.select({
				id: memoryEdges.id,
				sourceFactId: memoryEdges.sourceFactId,
				targetFactId: memoryEdges.targetFactId,
				relationType: memoryEdges.relationType,
			})
			.from(memoryEdges)
			.where(
				or(
					anyIds(
						memoryEdges.id,
						links.map((link) => link.id),
					),
					anyIds(memoryEdges.sourceFactId, [
						...new Set(links.map((link) => link.sourceFactId)),
					]),
				),
			),
		selectTotals(db, organizationId),
	]);
	return {
		facts: new Map(facts.map((row) => [row.id, row.inOrganization])),
		tediIds: new Set(owners.map((row) => row.id)),
		domainIds: new Set(domains.map((row) => row.id)),
		edges,
		totals: totals[0]!,
	};
}

/**
 * Insert the facts, then their links, in one transaction. A tedi, domain or
 * linked fact deleted since the check fails the whole transaction.
 */
export async function insertRecoveredFacts(
	db: DbClient,
	input: {
		organizationId: string;
		facts: RecoveredFact[];
		links: RecoveredLink[];
	},
) {
	const { organizationId } = input;
	const fields = FIELDS_NOT_IN_GRAPH;
	const [before, facts, links, after] = await db.batch([
		selectTotals(db, organizationId),
		db.all<{ id: string }>(sql`
			INSERT INTO memory_facts
				(id, organization_id, tedi_id, domain_id, content, summary, fact_type,
				confidence, valid_to, archived_at, priority, visibility, access_count,
				usage_count, created_at, updated_at, source, source_hash, topic_key,
				memory_scope, use_policy, review_status, status, metadata, valid_from)
			SELECT saved.id, ${organizationId}, saved."tediId", saved."domainId",
				saved.content, saved.summary, saved."factType", saved.confidence,
				saved."validTo", saved."archivedAt", saved.priority, saved.visibility,
				saved."accessCount", saved."usageCount", saved."createdAt",
				saved."updatedAt", ${fields.source}, ${fields.sourceHash},
				${fields.topicKey}, ${fields.memoryScope}, ${fields.usePolicy},
				${fields.reviewStatus}, ${fields.status}, ${fields.metadata}::jsonb,
				${fields.validFrom}
			FROM jsonb_to_recordset(${JSON.stringify(input.facts)}::text::jsonb) AS saved(
				id text, "tediId" text, "domainId" text, content text, summary text,
				"factType" text, confidence double precision, "validTo" text,
				"archivedAt" text, priority text, visibility text,
				"accessCount" bigint, "usageCount" bigint, "createdAt" text,
				"updatedAt" text)
			ON CONFLICT DO NOTHING
			RETURNING id`),
		db.all<{ id: string }>(sql`
			INSERT INTO memory_edges
				(id, source_fact_id, target_fact_id, relation_type, strength, context,
				created_at)
			SELECT saved.id, saved."sourceFactId", saved."targetFactId",
				saved."relationType", saved.strength, saved.context, saved."createdAt"
			FROM jsonb_to_recordset(${JSON.stringify(input.links)}::text::jsonb) AS saved(
				id text, "sourceFactId" text, "targetFactId" text,
				"relationType" text, strength double precision, context text,
				"createdAt" text)
			ON CONFLICT DO NOTHING
			RETURNING id`),
		selectTotals(db, organizationId),
	]);
	return {
		factIds: new Set(facts.map((row) => row.id)),
		linkIds: new Set(links.map((row) => row.id)),
		before: before[0]!,
		after: after[0]!,
	};
}

/** Written into a recovered decision's evidence, so it can be found again. */
export const DECISION_RECOVERY_SOURCE = "memory-graph-recovery:2026-11-06";

/**
 * What an inserted decision gets for the fields the graph never stored. Of its
 * evidence the graph kept only the links to facts.
 */
export const DECISION_FIELDS_NOT_IN_GRAPH = {
	outcome: null,
	runId: null,
	workItemId: null,
	toolCallRefs: null,
	proofRef: null,
	blameChain: null,
} as const satisfies Partial<typeof tediRationaleRecords.$inferInsert>;

export type RecoveredDecision = {
	id: string;
	tediId: string;
	action: string;
	rationale: string;
	category: string;
	confidence: number;
	outcomeStatus: RationaleOutcomeStatus;
	objectiveId: string | null;
	approvalRequestId: string | null;
	createdAt: string;
	completedAt: string | null;
	evidence: { factIds: string[]; source: string };
};

function selectDecisionTotal(db: DbClient, organizationId: string) {
	return db.all<{ total: number }>(sql`
		SELECT count(*)::int AS total FROM ${tediRationaleRecords}
		WHERE ${tediRationaleRecords.orgId} = ${organizationId}`);
}

/** Everything a restore checks its saved decisions against. */
export async function readDecisionRecoveryState(
	db: DbClient,
	input: {
		organizationId: string;
		decisionIds: string[];
		tediIds: string[];
	},
) {
	const { organizationId } = input;
	const [decisions, owners, total] = await db.batch([
		// Ids are unique across organizations, as for facts.
		db
			.select({
				id: tediRationaleRecords.id,
				inOrganization:
					sql<boolean>`${tediRationaleRecords.orgId} = ${organizationId}`.as(
						"in_organization",
					),
			})
			.from(tediRationaleRecords)
			.where(anyIds(tediRationaleRecords.id, input.decisionIds)),
		db
			.select({ id: tedis.id })
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, organizationId),
					anyIds(tedis.id, input.tediIds),
				),
			),
		selectDecisionTotal(db, organizationId),
	]);
	return {
		decisions: new Map(decisions.map((row) => [row.id, row.inOrganization])),
		tediIds: new Set(owners.map((row) => row.id)),
		total: total[0]!.total,
	};
}

/** Insert the decisions in one transaction. An existing row is left alone. */
export async function insertRecoveredDecisions(
	db: DbClient,
	input: { organizationId: string; decisions: RecoveredDecision[] },
) {
	const { organizationId } = input;
	const fields = DECISION_FIELDS_NOT_IN_GRAPH;
	const [before, decisions, after] = await db.batch([
		selectDecisionTotal(db, organizationId),
		db.all<{ id: string }>(sql`
			INSERT INTO tedi_rationale_records
				(id, org_id, tedi_id, action, rationale, category, confidence,
				outcome_status, objective_id, approval_request_id, created_at,
				completed_at, evidence, outcome, run_id, work_item_id, tool_call_refs,
				proof_ref, blame_chain)
			SELECT saved.id, ${organizationId}, saved."tediId", saved.action,
				saved.rationale, saved.category, saved.confidence,
				saved."outcomeStatus", saved."objectiveId", saved."approvalRequestId",
				saved."createdAt", saved."completedAt", saved.evidence,
				${fields.outcome}, ${fields.runId}, ${fields.workItemId},
				${fields.toolCallRefs}::jsonb, ${fields.proofRef}::jsonb,
				${fields.blameChain}::jsonb
			FROM jsonb_to_recordset(${JSON.stringify(input.decisions)}::text::jsonb) AS saved(
				id text, "tediId" text, action text, rationale text, category text,
				confidence double precision, "outcomeStatus" text, "objectiveId" text,
				"approvalRequestId" text, "createdAt" text, "completedAt" text,
				evidence jsonb)
			ON CONFLICT DO NOTHING
			RETURNING id`),
		selectDecisionTotal(db, organizationId),
	]);
	return {
		decisionIds: new Set(decisions.map((row) => row.id)),
		before: before[0]!.total,
		after: after[0]!.total,
	};
}
