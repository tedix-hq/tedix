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
	gapsRoute,
	graphRoute,
	healthRoute,
} from "./memory-graph/graph-operations";
import { optimizeRoute } from "./memory-graph/graph-optimize";
import { audit } from "./memory-graph/memory-audit";
import { search } from "./memory-graph/memory-search";
import { learn } from "./memory-graph/memory-learn";
import { reflect } from "./memory-graph/memory-reflect";
import {
	assemble,
	expertise,
	listDomainsRoute,
	stats,
} from "./memory-graph/memory-insights";
import { ask } from "./memory-graph/ask";
import { healthFindings } from "./memory-graph/gaps-health";
import { promote, reindex, review } from "./memory-graph/review-lifecycle";
import {
	listRevisions,
	listRecentRevisions,
	rollbackRevision,
} from "./memory-graph/revision-rollback";
import {
	feedback,
	link,
	opine,
	synthesize,
} from "./memory-graph/review-reasoning";
import { memoryGraphOs } from "./memory-graph/policy-operations";
import { importBundle } from "./memory-graph/import-bundle";

// =============================================================================
// ROUTER EXPORT
// =============================================================================

export const memoryGraphContractRouter = memoryGraphOs.router({
	browse,
	ask,
	listObservations,
	consolidateObservations,
	search,
	audit,
	learn,
	reflect,
	listDomains: listDomainsRoute,
	expertise,
	promote,
	review,
	listRevisions,
	listRecentRevisions,
	importBundle,
	rollbackRevision,
	reindex,
	stats,
	assemble,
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
