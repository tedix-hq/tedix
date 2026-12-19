import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as schemaMemoryFacts } from "../../schema/memory-facts";
import { tediRationaleRecords as schemaTediRationaleRecords } from "../../schema/rationale-records";
import { chunkForBoundParams } from "../../utils/batch";
import { extractFactIdsFromFlywheelEvidence } from "../flywheel/evidence-fact-ids";
import { evidenceReferencesFactsSql } from "../flywheel/evidence-references-facts";

/** Cap on fact-citing decisions scanned for fact-level repute. */
export const KNOWLEDGE_MARKET_FACT_DECISION_CAP = 500;
/** Cap on distinct cited fact ids resolved to producers. */
export const KNOWLEDGE_MARKET_FACT_ID_CAP = 1000;

/** Leave room for the organization id within D1's 100-parameter limit. */
const KNOWLEDGE_MARKET_FACT_ID_CHUNK = 50;

interface FactCitingDecision {
	tediId: string;
	evidence: unknown;
}

/** One resolved fact citation: a decision by `citingTediId` cited `factId`. */
export interface FactCitationLink {
	citingTediId: string;
	/** memory_facts.tedi_id of the cited fact; null = org/commons-scoped fact. */
	producerTediId: string | null;
	factId: string;
}

/**
 * `extractFactIdsFromFlywheelEvidence`, hardened for production evidence
 * shapes: one hostile `evidence` value (non-JSON text, double-encoded JSON,
 * unexpected object graphs) must never take the whole report down.
 */
function safeExtractFactIds(evidence: unknown): string[] {
	try {
		const ids = extractFactIdsFromFlywheelEvidence(evidence);
		return Array.isArray(ids)
			? ids.filter(
					(id): id is string => typeof id === "string" && id.length > 0,
				)
			: [];
	} catch {
		return [];
	}
}

/**
 * Resolve raw fact-citing decision rows into citation links using a
 * factId → producer map. Facts that do not resolve (deleted, other org,
 * heuristic false positives) are dropped, never guessed.
 */
function deriveFactCitationLinks(
	decisions: FactCitingDecision[],
	factProducers: Map<string, string | null>,
): FactCitationLink[] {
	const links: FactCitationLink[] = [];
	for (const { tediId: citingTediId, evidence } of decisions) {
		if (typeof citingTediId !== "string" || citingTediId.length === 0) continue;
		for (const factId of safeExtractFactIds(evidence)) {
			if (!factProducers.has(factId)) continue;
			links.push({
				citingTediId,
				producerTediId: factProducers.get(factId) ?? null,
				factId,
			});
		}
	}
	return links;
}

export async function readFactCitingDecisions(
	db: DbQueryClient,
	orgId: string,
	since: string,
): Promise<FactCitingDecision[]> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	return db
		.select({
			tediId: tediRationaleRecords.tediId,
			evidence: sql<unknown>`${tediRationaleRecords.evidence}`.as("evidence"),
		})
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.orgId, orgId),
				gte(tediRationaleRecords.createdAt, since),
				coreStore(db) === "postgres"
					? sql`CAST(${tediRationaleRecords.evidence} AS text) ~* '"(factIds?|fact_ids?|memoryFactIds?|memory_fact_ids?|retrievedFactIds?|retrieved_fact_ids?|retrievedFacts|retrieved_facts|usedFactIds|used_fact_ids|ignoredFactIds|ignored_fact_ids|notUsedFactIds|not_used_fact_ids|failedFactIds|failed_fact_ids)"'`
					: evidenceReferencesFactsSql(db),
			),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(KNOWLEDGE_MARKET_FACT_DECISION_CAP);
}

export async function resolveFactCitations(
	db: DbQueryClient,
	orgId: string,
	decisions: FactCitingDecision[],
) {
	const memoryFacts = coreTable(db, schemaMemoryFacts);
	const citedFactIds = new Set<string>();
	for (const decision of decisions) {
		for (const factId of safeExtractFactIds(decision.evidence)) {
			citedFactIds.add(factId);
		}
	}
	const factIdsTruncated = citedFactIds.size > KNOWLEDGE_MARKET_FACT_ID_CAP;
	const boundedFactIds = [...citedFactIds].slice(
		0,
		KNOWLEDGE_MARKET_FACT_ID_CAP,
	);
	const factProducers = new Map<string, string | null>();
	for (const factIdChunk of chunkForBoundParams(
		boundedFactIds,
		KNOWLEDGE_MARKET_FACT_ID_CHUNK,
	)) {
		const rows = await db
			.select({ id: memoryFacts.id, tediId: memoryFacts.tediId })
			.from(memoryFacts)
			.where(
				and(
					eq(memoryFacts.organizationId, orgId),
					inArray(memoryFacts.id, factIdChunk),
				),
			);
		for (const row of rows) {
			if (typeof row.id !== "string") continue;
			factProducers.set(row.id, row.tediId ?? null);
		}
	}
	return {
		factCitations: deriveFactCitationLinks(decisions, factProducers),
		factIdsTruncated,
	};
}
