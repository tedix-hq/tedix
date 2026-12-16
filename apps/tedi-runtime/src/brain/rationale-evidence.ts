import type { Observation } from "@tedix/context-core/types";
import type { MemorySearchResult } from "./platform-client-memory.js";
import type { PlatformClient } from "./platform-client.js";

// ── Public retrieval shapes ─────────────────────────────────────────────────

export interface RetrievedFactSource {
	factId: string;
	domain?: string;
	confidence?: number;
	score?: number;
}

export interface RetrievedEvidence {
	factIds: string[];
	sources: RetrievedFactSource[];
	retrievalQuery: string;
	retrievalMode: "assemble" | "search";
	retrievedAt: string;
}

export interface RationaleCorrelation {
	traceId?: string;
	/**
	 * WS1 execution link: the STABLE runtime runId of the turn being bridged —
	 * the same id the ledger mirror writes the run's event chain under. Attached
	 * to every record this bridge creates so episodes are span-checkable.
	 */
	runId?: string;
	/**
	 * WS1 execution link: tool-call refs from the runtime event ledger for THIS
	 * turn (e.g. `{runId}:step:{stepNumber}:{toolName}`). Attached to every
	 * record this bridge creates.
	 */
	toolCallRefs?: string[];
	workItemId?: string;
	objectiveId?: string;
	sourceSessionId?: string;
}

interface EvidenceLogger {
	log(msg: string): void;
}

const BRIDGE_EVIDENCE_SOURCE = "brain-bridge/rationale-bridge";

// ── Evidence helpers ────────────────────────────────────────────────────────

export function buildRationaleEvidence(
	retrievalEvidence: RetrievedEvidence | undefined,
	obs: Observation,
	correlation?: RationaleCorrelation,
): Record<string, unknown> {
	return {
		source: BRIDGE_EVIDENCE_SOURCE,
		...(correlation?.traceId ? { traceId: correlation.traceId } : {}),
		...(correlation?.runId ? { runId: correlation.runId } : {}),
		...(correlation?.sourceSessionId
			? { sourceSessionId: correlation.sourceSessionId }
			: {}),
		...(correlation?.workItemId ? { workItemId: correlation.workItemId } : {}),
		...(correlation?.objectiveId
			? { objectiveId: correlation.objectiveId }
			: {}),
		observation: {
			type: obs.type,
			priority: obs.priority,
			date: obs.date,
			time: obs.time,
		},
		...(retrievalEvidence
			? {
					factIds: retrievalEvidence.factIds,
					retrievedFacts: retrievalEvidence.sources,
					retrievalQuery: retrievalEvidence.retrievalQuery,
					retrievalMode: retrievalEvidence.retrievalMode,
					retrievedAt: retrievalEvidence.retrievedAt,
				}
			: {}),
	};
}

function evidenceFromSearchResult(
	query: string,
	result: MemorySearchResult,
): RetrievedEvidence | undefined {
	const sources: RetrievedFactSource[] = [];
	for (const item of result.results ?? []) {
		const factId = item.fact?.id ?? item.factId;
		if (!factId) continue;
		sources.push({
			factId,
			domain: item.fact?.domain,
			confidence: item.fact?.confidence,
			score: item.score,
		});
		if (sources.length >= 8) break;
	}
	if (sources.length === 0) return undefined;
	return {
		factIds: sources.map((source) => source.factId),
		sources,
		retrievalQuery: query,
		retrievalMode: "search",
		retrievedAt: new Date().toISOString(),
	};
}

/** Upper bound on the recall query, matching the former per-observation cap. */
const EVIDENCE_QUERY_MAX_CHARS = 500;

/**
 * One bounded recall query for every observation that may open a record this
 * turn. A single observation keeps its exact former query (content + details);
 * several share the budget evenly by content so each one is represented.
 */
function combinedEvidenceQuery(observations: Observation[]): string {
	const [obs] = observations;
	if (observations.length === 1 && obs) {
		return [obs.content, ...obs.details]
			.join(" ")
			.slice(0, EVIDENCE_QUERY_MAX_CHARS);
	}
	const share = Math.floor(EVIDENCE_QUERY_MAX_CHARS / observations.length);
	return observations
		.map((obs) => obs.content.slice(0, share).trim())
		.filter(Boolean)
		.join(" ")
		.slice(0, EVIDENCE_QUERY_MAX_CHARS);
}

/**
 * Per-turn evidence loader: at most ONE memory search per bridge run, issued
 * lazily on the first record that needs it and shared by every record the turn
 * opens. Caller-supplied retrieval evidence still wins and costs no search.
 */
export function createTurnEvidenceLoader(
	platform: PlatformClient,
	cachedEvidence: RetrievedEvidence | undefined,
	candidates: Observation[],
	logger: EvidenceLogger,
): () => Promise<RetrievedEvidence | undefined> {
	let pending: Promise<RetrievedEvidence | undefined> | undefined;
	return () => {
		if (cachedEvidence?.factIds.length) return Promise.resolve(cachedEvidence);
		pending ??= (async () => {
			const query = combinedEvidenceQuery(candidates);
			if (!query.trim()) return undefined;
			try {
				const result = await platform.memorySearch(query, 5);
				return evidenceFromSearchResult(query, result);
			} catch (err) {
				logger.log(
					`[brain-bridge] Rationale: targeted evidence search skipped (${err instanceof Error ? err.message : String(err)})`,
				);
				return undefined;
			}
		})();
		return pending;
	};
}
