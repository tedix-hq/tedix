import {
	browse,
	listObservations,
	consolidateObservations,
} from "./memory-graph/observations";
/**
 * memory-graph router composition.
 * Capability handlers and shared policy live in ./memory-graph/.
 */
import {
	assembleRoute,
	auditRoute,
	expertiseRoute,
	gapsRoute,
	graphRoute,
	healthRoute,
	listDomainsRoute,
	optimizeRoute,
	searchRoute,
	statsRoute,
} from "./memory-graph/graph-operations";
import { ask } from "./memory-graph/ask";
import { learn, reflect } from "./memory-graph/retrieval-learning";
import { healthFindings } from "./memory-graph/gaps-health";
import {
	promote,
	reindex,
	review,
	listRevisions,
	listRecentRevisions,
	rollbackRevision,
} from "./memory-graph/review-lifecycle";
import {
	feedback,
	link,
	opine,
	synthesize,
} from "./memory-graph/review-reasoning";
import { memoryGraphOs } from "./memory-graph/policy-operations";

// =============================================================================
// ROUTER EXPORT
// =============================================================================

export const memoryGraphContractRouter = memoryGraphOs.router({
	browse,
	ask,
	listObservations,
	consolidateObservations,
	search: searchRoute,
	audit: auditRoute,
	learn,
	reflect,
	listDomains: listDomainsRoute,
	expertise: expertiseRoute,
	promote,
	review,
	listRevisions,
	listRecentRevisions,
	rollbackRevision,
	reindex,
	stats: statsRoute,
	assemble: assembleRoute,
	gaps: gapsRoute,
	health: healthRoute,
	healthFindings,
	link,
	synthesize,
	opine,
	feedback,
	graph: graphRoute,
	optimize: optimizeRoute,
});
