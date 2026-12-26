import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { JsonValueSchema } from "../schemas/common";

const GraphMetaSchema = z.object({
	graphConfigured: z.boolean(),
	graphHealthy: z.boolean(),
	projectionState: z.enum(["disabled", "catching_up", "ready", "degraded"]),
	projectionReady: z.boolean(),
	projectionReason: z.string().nullable(),
	persistedWatermark: z.number().int().nonnegative(),
	gdsWatermark: z.number().int().nonnegative(),
	degraded: z.boolean(),
	source: z.enum(["neo4j", "none"]),
});

export const memoryGraphQueries = {
	/** Get graph visualization data for dashboard rendering */
	visualization: oc
		.route({
			description:
				"Load nodes and edges for a knowledge map, decision trace, expertise view, or cross-tedi view.",
			method: "GET",
			path: "/memory/graph/visualization",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "get_graph_visualization",
				renameFrom: "graph_visualization",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				view: z
					.enum([
						"knowledge_map",
						"decision_trace",
						"expertise_radar",
						"cross_tedi",
					])
					.default("knowledge_map"),
				tediId: z.string().optional(),
				domainId: z.string().optional(),
				centerFactId: z
					.string()
					.optional()
					.describe("Center the graph on a specific fact (neighborhood view)"),
				decisionId: z
					.string()
					.optional()
					.describe("Required for decision_trace view"),
				depth: z.number().min(1).max(5).optional().default(2),
				maxNodes: z.number().min(10).max(500).optional().default(100),
			}),
		)
		.output(
			z.object({
				nodes: z.array(
					z.object({
						id: z.string(),
						label: z.string(),
						type: z.enum([
							"fact",
							"decision",
							"domain",
							"tedi",
							"skill",
							"knowledge_entry",
						]),
						properties: z.record(z.string(), JsonValueSchema),
					}),
				),
				edges: z.array(
					z.object({
						source: z.string(),
						target: z.string(),
						type: z.string(),
						properties: z.record(z.string(), JsonValueSchema),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Find structurally similar facts via graph topology (FastRP embeddings) */
	similar: oc
		.route({
			description: "Find facts similar to a fact in the memory graph.",
			method: "GET",
			path: "/memory/graph/similar",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "find_similar_graph_facts",
				renameFrom: "graph_similar",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				factId: z.string(),
				topK: z.number().min(1).max(50).optional().default(10),
			}),
		)
		.output(
			z.object({
				results: z.array(
					z.object({
						factId: z.string(),
						score: z.number(),
						source: z.enum(["structural", "semantic", "hybrid"]),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Find shortest path between two facts */
	path: oc
		.route({
			description: "Find a path between two facts in the memory graph.",
			method: "GET",
			path: "/memory/graph/path",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "find_graph_path",
				renameFrom: "graph_path",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				factIdA: z.string(),
				factIdB: z.string(),
				maxHops: z.number().min(1).max(10).optional().default(6),
			}),
		)
		.output(
			z.object({
				path: z
					.object({
						factIds: z.array(z.string()),
						relationTypes: z.array(z.string()),
						hops: z.number(),
					})
					.nullable(),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Detect knowledge communities/clusters using Louvain community detection */
	communities: oc
		.route({
			description: "List groups of related facts in the memory graph.",
			method: "GET",
			path: "/memory/graph/communities",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "list_graph_communities",
				renameFrom: "graph_communities",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				domainId: z.string().optional(),
				minSize: z.number().min(1).optional().default(2),
			}),
		)
		.output(
			z.object({
				communities: z.array(
					z.object({
						communityId: z.number(),
						factIds: z.array(z.string()),
						size: z.number(),
						dominantDomain: z.string().nullable(),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Get influence scores (PageRank) for facts */
	influence: oc
		.route({
			description: "Read influence rankings from the memory graph.",
			method: "GET",
			path: "/memory/graph/influence",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "get_graph_influence",
				renameFrom: "graph_influence",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				domainId: z.string().optional(),
				topK: z.number().min(1).max(100).optional().default(20),
			}),
		)
		.output(
			z.object({
				scores: z.array(
					z.object({
						factId: z.string(),
						pageRank: z.number(),
						summary: z.string().nullable(),
						factType: z.string(),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Deep graph traversal from a starting fact */
	traverse: oc
		.route({
			description:
				"Follow relationships from a starting fact up to the requested depth.",
			method: "GET",
			path: "/memory/graph/traverse",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "traverse_memory_graph",
				renameFrom: "graph_traverse",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				startFactId: z.string(),
				maxDepth: z.number().min(1).max(5).optional().default(3),
				maxNodes: z.number().min(1).max(200).optional().default(80),
			}),
		)
		.output(
			z.object({
				facts: z.array(
					z.object({
						factId: z.string(),
						content: z.string(),
						summary: z.string().nullable(),
						factType: z.string(),
						confidence: z.number(),
						depth: z.number(),
					}),
				),
				edges: z.array(
					z.object({
						sourceFactId: z.string(),
						targetFactId: z.string(),
						relationType: z.string(),
						strength: z.number(),
						context: z.string().nullable(),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Get edges for a specific fact */
	edges: oc
		.route({
			description: "List relationships connected to a fact.",
			method: "GET",
			path: "/memory/graph/edges",
			tags: ["memory-graph"],
			mcp: {
				tool: "list_graph_edges",
				renameFrom: "graph_edges",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				factId: z.string(),
				relationType: z.string().optional(),
				direction: z.enum(["in", "out", "both"]).optional().default("both"),
			}),
		)
		.output(
			z.object({
				edges: z.array(
					z.object({
						sourceFactId: z.string(),
						targetFactId: z.string(),
						relationType: z.string(),
						strength: z.number(),
						context: z.string().nullable(),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Trace causal chain for a decision (upstream evidence + downstream effects) */
	causalChain: oc
		.route({
			description: "Trace the causal links around a fact.",
			method: "GET",
			path: "/memory/graph/causal-chain",
			tags: ["memory-graph"],
			mcp: {
				hidden: true,
				retired: true,
				tool: "get_graph_causal_chain",
				renameFrom: "graph_causal_chain",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				decisionId: z.string(),
				maxDepth: z.number().min(1).max(10).optional().default(5),
			}),
		)
		.output(
			z.object({
				decisionId: z.string(),
				nodes: z.array(
					z.object({
						id: z.string(),
						type: z.enum(["decision", "fact"]),
						label: z.string(),
						depth: z.number(),
					}),
				),
				edges: z.array(
					z.object({
						source: z.string(),
						target: z.string(),
						relationType: z.string(),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),

	/** Find decisions with shared evidence (structural precedents) */
	similarDecisions: oc
		.route({
			description:
				"Find similar past decisions with their rationale, outcome, and match score.",
			method: "GET",
			path: "/memory/graph/similar-decisions",
			tags: ["memory-graph"],
			mcp: {
				tool: "find_similar_decisions",
				renameFrom: "graph_similar_decisions",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.object({
				decisionId: z.string().optional(),
				category: z.string().optional(),
				tediId: z.string().optional(),
				topK: z.number().min(1).max(50).optional().default(10),
			}),
		)
		.output(
			z.object({
				decisions: z.array(
					z.object({
						decisionId: z.string(),
						action: z.string(),
						rationale: z.string(),
						outcomeStatus: z.string(),
						confidence: z.number(),
						score: z.number(),
					}),
				),
				meta: GraphMetaSchema.optional(),
			}),
		),
};
