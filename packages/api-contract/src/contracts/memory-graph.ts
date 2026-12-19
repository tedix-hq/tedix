import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	memoryGraphDiagnostics,
	memoryGraphInsights,
} from "./memory-graph-diagnostics";
import { memoryGraphLearning } from "./memory-graph-learning";
import { memoryGraphLifecycle } from "./memory-graph-lifecycle";
import { memoryGraphMaintenance } from "./memory-graph-maintenance";
import { memoryGraphOptimization } from "./memory-graph-optimization";
import { memoryGraphQueries } from "./memory-graph-queries";
import { memoryGraphRetrieval } from "./memory-graph-retrieval";
import { memoryGraphSynthesis } from "./memory-graph-synthesis";

const base = oc.errors(baseErrors).route({ tags: ["memory-graph"] });

export const memoryGraphContract = base.router({
	browse: memoryGraphRetrieval.browse,
	listObservations: memoryGraphRetrieval.listObservations,
	consolidateObservations: memoryGraphLearning.consolidateObservations,
	ask: memoryGraphRetrieval.ask,
	search: memoryGraphRetrieval.search,
	audit: memoryGraphRetrieval.audit,
	learn: memoryGraphLearning.learn,
	reflect: memoryGraphLearning.reflect,
	listDomains: memoryGraphInsights.listDomains,
	assemble: memoryGraphRetrieval.assemble,
	expertise: memoryGraphInsights.expertise,
	...memoryGraphLifecycle,
	...memoryGraphDiagnostics,
	...memoryGraphSynthesis,
	feedback: memoryGraphRetrieval.feedback,

	graph: oc.route({ tags: ["memory-graph"] }).router({
		...memoryGraphQueries,
		...memoryGraphMaintenance,
	}),

	optimize: memoryGraphOptimization,
});
