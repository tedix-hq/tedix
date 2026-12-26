import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	DomainSchema,
	ExpertiseLevelSchema,
	FactSchema,
	GapSeveritySchema,
	MemoryHealthFindingsSchema,
	MemoryHealthSchema,
} from "../schemas/memory-graph";

export const memoryGraphInsights = {
	listDomains: oc
		.route({
			description: "List memory domains.",
			method: "GET",
			path: "/memory/domains",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.read" },
		})
		.output(z.object({ domains: z.array(DomainSchema) })),

	expertise: oc
		.route({
			description:
				"Read expertise and supporting evidence for a tedi or domain.",
			method: "POST",
			path: "/memory/expertise",
			tags: ["memory-graph"],
			mcp: {
				tool: "get_memory_expertise",
				renameFrom: "expertise_memory_graph",
				kind: "read",
				scope: "mcp:memory.read",
				endpointScope: true,
				approvedMachineScopes: ["tedis:read"],
			},
		})
		.input(
			z.object({
				tediId: z
					.string()
					.optional()
					.describe(
						"Tedi to get expertise for (auto-inferred from auth token if omitted)",
					),
				domain: z.string().optional().describe("Filter to specific domain"),
			}),
		)
		.output(
			z.object({
				expertise: z.array(
					z.object({
						id: z.string(),
						tediId: z.string(),
						domainId: z.string(),
						domainName: z.string().nullable().optional(),
						factCount: z.number(),
						avgConfidence: z.number(),
						competenceScore: z
							.number()
							.describe(
								"Weighted competence score: AVG(confidence * usageBoost) per domain, where usageBoost = clamp(0.85, usageCount/max(1,accessCount), 1.3). Domains with high-confidence, actively-used facts rank higher.",
							),
						expertiseLevel: ExpertiseLevelSchema,
						lastActivityAt: z.string().nullable().optional(),
						createdAt: z.string().nullable().optional(),
						updatedAt: z.string().nullable().optional(),
					}),
				),
			}),
		),
};

export const memoryGraphDiagnostics = {
	// ---- Reindex (admin: rebuild vector index from D1) ----
	reindex: oc
		.route({
			description:
				"Rebuild the memory search index. Use dry run to count affected records first.",
			method: "POST",
			path: "/memory/reindex",
			tags: ["memory-graph"],
			mcp: { hidden: true, retired: true, scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				domain: z
					.string()
					.optional()
					.describe("Only reindex a specific domain"),
				tediId: z.string().optional().describe("Only reindex a specific tedi"),
				dryRun: z
					.boolean()
					.optional()
					.default(false)
					.describe("Count without actually reindexing"),
			}),
		)
		.output(
			z.object({
				indexed: z.number(),
				skipped: z.number(),
				errors: z.number(),
				durationMs: z.number(),
			}),
		),

	// ---- Stats ----
	stats: oc
		.route({
			description:
				"Read fact, relationship, and domain counts, with fact types and average confidence.",
			method: "GET",
			path: "/memory/stats",
			tags: ["memory-graph"],
			mcp: {
				tool: "get_memory_stats",
				renameFrom: "stats_memory_graph",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.output(
			z.object({
				totalFacts: z.number(),
				totalEdges: z.number(),
				totalDomains: z.number(),
				factsByType: z.record(z.string(), z.number()),
				factsByDomain: z.record(z.string(), z.number()),
				avgConfidence: z.number(),
			}),
		),

	// ---- Gaps ----
	gaps: oc.route({ tags: ["memory-graph"] }).router({
		detect: oc
			.route({
				description: "Analyze a domain and record gaps in its knowledge.",
				method: "POST",
				path: "/memory/gaps/detect",
				tags: ["memory-graph"],
				mcp: {
					tool: "detect_memory_gaps",
					renameFrom: "gaps_detect",
					scope: "mcp:memory.write",
				},
			})
			.input(
				z.object({
					domain: z.string().describe("Domain to analyze for gaps"),
					tediId: z.string().optional(),
				}),
			)
			.output(
				z.object({
					gapsFound: z.array(FactSchema),
					domain: z.string(),
				}),
			),

		list: oc
			.route({
				description: "List knowledge gaps by domain, severity, or tedi.",
				method: "POST",
				path: "/memory/gaps/list",
				tags: ["memory-graph"],
				mcp: {
					tool: "list_memory_gaps",
					renameFrom: "gaps_list",
					scope: "mcp:memory.read",
				},
			})
			.input(
				z.strictObject({
					domain: z.string().optional(),
					severity: GapSeveritySchema.optional(),
					tediId: z.string().optional(),
					limit: z.number().int().min(1).max(100).optional(),
				}),
			)
			.output(z.object({ gaps: z.array(FactSchema) })),

		resolve: oc
			.route({
				description:
					"Close a knowledge gap and link the fact that resolved it.",
				method: "POST",
				path: "/memory/gaps/resolve",
				tags: ["memory-graph"],
				mcp: {
					tool: "resolve_memory_gap",
					renameFrom: "gaps_resolve",
					scope: "mcp:memory.write",
					endpointScope: true,
					approvedMachineScopes: ["tedis:write"],
				},
			})
			.input(
				z.object({
					gapId: z.string(),
					resolvedByFactId: z.string(),
				}),
			)
			.output(z.object({ success: z.boolean() })),

		report: oc
			.route({
				description:
					"Summarize open and resolved knowledge gaps by domain and severity.",
				method: "GET",
				path: "/memory/gaps/report",
				tags: ["memory-graph"],
				mcp: {
					tool: "get_memory_gap_report",
					renameFrom: "gaps_report",
					scope: "mcp:memory.read",
				},
			})
			.output(
				z.object({
					totalGaps: z.number(),
					resolvedGaps: z.number(),
					byDomain: z.record(z.string(), z.number()),
					bySeverity: z.record(z.string(), z.number()),
				}),
			),
	}),

	// ---- Health (extended) ----
	health: oc
		.route({
			description: "Read memory health and graph connection status.",
			method: "GET",
			path: "/memory/health",
			tags: ["memory-graph"],
			mcp: {
				tool: "get_memory_health",
				renameFrom: "health_memory_graph",
				scope: "mcp:memory.read",
			},
		})
		.output(MemoryHealthSchema),
	healthFindings: oc
		.route({
			description:
				"Read checks and warnings about the health of the memory system.",
			method: "GET",
			path: "/memory/health/findings",
			tags: ["memory-graph"],
			mcp: {
				tool: "get_memory_health_findings",
				renameFrom: "health_findings",
				scope: "mcp:memory.read",
			},
		})
		.output(MemoryHealthFindingsSchema),
};
