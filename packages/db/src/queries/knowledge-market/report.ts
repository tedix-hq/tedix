import type { DbQueryClient } from "../../query-client";
import {
	KNOWLEDGE_MARKET_FACT_DECISION_CAP,
	KNOWLEDGE_MARKET_FACT_ID_CAP,
	readFactCitingDecisions,
	resolveFactCitations,
} from "./fact-citations";
import { readCommonsInventory, readSkillOwnership } from "./inventory";
import {
	buildKnowledgeMarketReport,
	type KnowledgeMarketReport,
} from "./report-aggregation";
import {
	KNOWLEDGE_MARKET_FLOW_GROUP_CAP,
	readSkillFlows,
	readSkillRepute,
} from "./skill-usage";

const KNOWLEDGE_MARKET_DEFAULT_WINDOW_DAYS = 14;

function reportCaveats(truncation: {
	flows: boolean;
	factDecisions: boolean;
	factIds: boolean;
}): string[] {
	const caveats = [
		"Fact-producer attribution uses memory_facts.tedi_id — a scope column stamped at learn time, a provenance proxy, not a dedicated producer ledger. Facts promoted to org scope (tedi_id NULL) count as commons, so fact-level repute undercounts producers of org-promoted facts.",
		`Fact citations are extracted heuristically from rationale evidence JSON (key-pattern based) over at most ${KNOWLEDGE_MARKET_FACT_DECISION_CAP} most recent fact-citing decisions in the window; unresolvable fact ids are dropped, never guessed.`,
		"Usage events without a tedi actor (direct human/org-level reports) are excluded from repute, reciprocity, and localness; they still count toward commons utilization and org execution totals.",
		"Reciprocity and isolates are defined on the skill market only (commons use is localness relief, not a pair flow; fact citations do not clear the isolate flag).",
		"Commons inventory excludes app-scoped skills (app_id set) per the WS6 portfolio population audit.",
	];
	if (truncation.flows) {
		caveats.push(
			`Flow scan truncated at ${KNOWLEDGE_MARKET_FLOW_GROUP_CAP} (user, owner) groups — pair and share figures are floors.`,
		);
	}
	if (truncation.factDecisions) {
		caveats.push(
			`Fact-citation scan truncated at ${KNOWLEDGE_MARKET_FACT_DECISION_CAP} decisions — fact-repute counts are floors.`,
		);
	}
	if (truncation.factIds) {
		caveats.push(
			`Cited-fact resolution truncated at ${KNOWLEDGE_MARKET_FACT_ID_CAP} distinct fact ids — fact-repute counts are floors.`,
		);
	}
	return caveats;
}

/** Read the capped, org-scoped ledger rows for a knowledge-market report. */
export async function getKnowledgeMarketReport(
	db: DbQueryClient,
	access: { orgId: string },
	options: { windowDays?: number } = {},
): Promise<KnowledgeMarketReport> {
	const { orgId } = access;
	const windowDays = Math.min(
		Math.max(options.windowDays ?? KNOWLEDGE_MARKET_DEFAULT_WINDOW_DAYS, 1),
		90,
	);
	const since = new Date(
		Date.now() - windowDays * 24 * 60 * 60 * 1000,
	).toISOString();

	const [flows, repute, commons, ownership, factDecisions] = await Promise.all([
		readSkillFlows(db, orgId, since),
		readSkillRepute(db, orgId, since),
		readCommonsInventory(db, orgId, since),
		readSkillOwnership(db, orgId),
		readFactCitingDecisions(db, orgId, since),
	]);
	const { factCitations, factIdsTruncated } = await resolveFactCitations(
		db,
		orgId,
		factDecisions,
	);

	return buildKnowledgeMarketReport({
		orgId,
		windowDays,
		since,
		generatedAt: new Date().toISOString(),
		flows,
		repute,
		commons,
		ownership,
		factCitations,
		caveats: reportCaveats({
			flows: flows.length >= KNOWLEDGE_MARKET_FLOW_GROUP_CAP,
			factDecisions: factDecisions.length >= KNOWLEDGE_MARKET_FACT_DECISION_CAP,
			factIds: factIdsTruncated,
		}),
	});
}
