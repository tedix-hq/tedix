import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Memory Graph Contract
 * oRPC contract for the knowledge graph API.
 *
 * Minimal surface — 3 core operations + domain management.
 * Designed for MCP memory server consumption.
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import * as z from "zod";
import { JsonValueSchema } from "../schemas/common";
import {
	MemoryImportInputSchema,
	MemoryImportOutputSchema,
} from "../schemas/memory-import";
import {
	MemoryRevisionHistorySchema,
	MemoryRevisionReceiptSchema,
} from "../schemas/memory-revision";
import {
	MemoryBrowseInputSchema,
	MemoryBrowseOutputSchema,
} from "../schemas/memory-browser";
import {
	DomainSchema,
	EdgeSchema,
	ExpertiseLevelSchema,
	FactSchema,
	GapSeveritySchema,
	FactTypeSchema,
	MemoryFeedbackSignalSchema,
	MemoryHealthSchema,
	MemoryHealthFindingsSchema,
	MemoryReviewStatusSchema,
	MemoryQuestionInputSchema,
	MemoryQuestionOutputSchema,
	MemoryFactHistoryInputSchema,
	MemoryFactRollbackInputSchema,
	MemoryScopeSchema,
	MemorySourceEvidenceSchema,
	MemoryUsePolicySchema,
	PrioritySchema,
	RelationTypeSchema,
	RecentMemoryRevisionsInputSchema,
	RecentMemoryRevisionsOutputSchema,
	RecallProvenanceSchema,
	SearchResultSchema,
	VisibilitySchema,
} from "../schemas/memory-graph";
import { memoryGraphMaintenance } from "./memory-graph-maintenance";
import { memoryGraphOptimization } from "./memory-graph-optimization";
import { memoryGraphSynthesis } from "./memory-graph-synthesis";
import { memoryGraphQueries } from "./memory-graph-queries";

// ============================================================================
// Contract
// ============================================================================

export const MemoryGraphSearchInputSchema = z
	.strictObject({
		recordAccess: z
			.literal(false)
			.optional()
			.describe(
				"Skip optional recall access metrics; results and access checks are unchanged",
			),
		query: z
			.string()
			.min(1)
			.optional()
			.describe("Natural language search query"),
		topicKey: z
			.string()
			.min(1)
			.optional()
			.describe("Exact topic key lookup for stateful memory baselines"),
		tediId: z
			.string()
			.optional()
			.describe("Filter to specific tedi (also applies visibility rules)"),
		domain: z.string().optional().describe("Filter by domain name"),
		visibility: VisibilitySchema.optional().describe(
			"Filter by visibility level",
		),
		factType: FactTypeSchema.optional(),
		priority: PrioritySchema.optional().describe("Filter by priority level"),
		minConfidence: z.number().min(0).max(1).optional().default(0.3),
		topK: z.number().min(1).max(50).optional().default(10),
		includeRelated: z
			.boolean()
			.optional()
			.default(false)
			.describe("Include related facts via graph edges"),
		includeGraphAnchors: z
			.boolean()
			.optional()
			.default(false)
			.describe(
				"Include graph-anchor facts that are normally excluded from recall",
			),
	})
	.refine(
		(input) =>
			Boolean(input.query?.trim().length) ||
			Boolean(input.topicKey?.trim().length),
		{
			message: "Provide query or topicKey",
			path: ["query"],
		},
	);

export const MemoryGraphReviewInputSchema = z
	.object({
		factId: z.string().min(1).describe("Fact to review"),
		tediId: z
			.string()
			.optional()
			.describe(
				"Tedi performing the review; injected by aggregate tedi tools.",
			),
		reviewStatus: MemoryReviewStatusSchema.optional(),
		usePolicy: MemoryUsePolicySchema.optional(),
		priority: PrioritySchema.optional(),
		visibility: VisibilitySchema.optional(),
		topicKey: z.string().min(1).optional(),
		archived: z
			.boolean()
			.optional()
			.describe("Set true to soft-archive the fact, false to unarchive it."),
		reason: z
			.string()
			.trim()
			.min(1)
			.max(2000)
			.optional()
			.describe("Short audit reason for the lifecycle update."),
	})
	.refine(
		(input) =>
			input.reviewStatus !== undefined ||
			input.usePolicy !== undefined ||
			input.priority !== undefined ||
			input.visibility !== undefined ||
			input.topicKey !== undefined ||
			input.archived !== undefined ||
			input.reason !== undefined,
		{
			message: "Provide at least one lifecycle field",
			path: ["reviewStatus"],
		},
	);

const MemoryGraphAuditInputSchema = z.object({
	tediId: z
		.string()
		.optional()
		.describe("Tedi whose brain should be audited; defaults to caller tedi."),
	scope: z
		.enum(["self", "org", "visible", "all"])
		.optional()
		.describe(
			"self=this tedi's facts; org=org/shared facts; visible=self+org/shared; all=all org facts.",
		),
	topicKeyState: z.enum(["any", "missing", "present"]).optional(),
	reviewStatus: MemoryReviewStatusSchema.optional(),
	priority: PrioritySchema.optional(),
	usePolicy: MemoryUsePolicySchema.optional(),
	factType: FactTypeSchema.optional(),
	status: z.enum(["probation", "active"]).optional(),
	sourceSessionId: z.string().optional(),
	sourcePrefix: z.string().optional(),
	producer: z.string().optional(),
	search: z.string().optional(),
	includeArchived: z.boolean().optional(),
	limit: z.number().int().positive().max(100).optional(),
	offset: z.number().int().min(0).optional(),
	orderBy: z.enum(["created_desc", "updated_desc"]).optional(),
});

const MemoryGraphAuditFactSchema = z.object({
	id: z.string(),
	tediId: z.string().nullable(),
	contentPreview: z.string(),
	summary: z.string().nullable(),
	factType: z.string(),
	confidence: z.number(),
	status: z.string().nullable(),
	source: z.string().nullable(),
	sourceSessionId: z.string().nullable(),
	topicKey: z.string().nullable(),
	memoryScope: z.string().nullable(),
	usePolicy: z.string().nullable(),
	reviewStatus: z.string().nullable(),
	metadata: z.unknown(),
	producer: z.string().nullable(),
	sourceKind: z.string().nullable(),
	priority: z.string().nullable(),
	visibility: z.string().nullable(),
	promotedFrom: z.string().nullable(),
	promotedAt: z.string().nullable(),
	archivedAt: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
});

const MemoryGraphAuditOutputSchema = z.object({
	ok: z.literal(true),
	filters: z.record(z.string(), JsonValueSchema),
	counts: z.object({
		total: z.number(),
		activePendingMissingTopicKey: z.number(),
		byReviewStatus: z.record(z.string(), z.number()),
		byPriority: z.record(z.string(), z.number()),
		byFactType: z.record(z.string(), z.number()),
		byProducer: z.record(z.string(), z.number()),
	}),
	facts: z.array(MemoryGraphAuditFactSchema),
	nextOffset: z.number().nullable(),
});

const base = oc.errors(baseErrors).route({ tags: ["memory-graph"] });

export const memoryGraphContract = base.router({
	browse: oc
		.route({
			description: "Browse memories by scope and filter.",
			mcp: { tool: "browse_memories", kind: "read", scope: "mcp:memory.read" },
		})
		.input(MemoryBrowseInputSchema)
		.output(MemoryBrowseOutputSchema),
	listObservations: oc
		.route({
			description:
				"List observations by topic or tedi, optionally including history.",
			mcp: {
				tool: "list_memory_observations",
				kind: "read",
				scope: "mcp:memory.read",
			},
		})
		.input(
			z.strictObject({
				topicKey: z.string().min(1).optional(),
				tediId: z.string().optional(),
				includeHistory: z.boolean().optional(),
				limit: z.number().int().min(1).max(100).optional(),
			}),
		)
		.output(z.strictObject({ facts: z.array(FactSchema) })),
	consolidateObservations: oc
		.route({
			description:
				"Consolidate repeated observations by topic or tedi and report overflow.",
			mcp: {
				tool: "consolidate_memory_observations",
				kind: "write",
				scope: "mcp:memory.write",
			},
		})
		.input(
			z.strictObject({
				topicKey: z.string().min(1).optional(),
				tediId: z.string().optional(),
			}),
		)
		.output(z.strictObject({ observations: z.number(), overflow: z.number() })),
	ask: oc
		.route({
			description: "Answer a question using evidence from the memory graph.",
			mcp: { scope: "mcp:memory.read" },
		})
		.input(MemoryQuestionInputSchema)
		.output(MemoryQuestionOutputSchema),

	// ---- Search (the main entry point) ----
	search: oc
		.route({
			description:
				"Search the memory graph for relevant facts and their sources.",
			method: "POST",
			path: "/memory/search",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.read" },
		})
		.input(MemoryGraphSearchInputSchema)
		.output(
			z.object({
				results: z.array(SearchResultSchema),
				totalFacts: z.number(),
				query: z.string(),
				retrievalMs: z.number().optional(),
				totalFactsApproximate: z
					.boolean()
					.optional()
					.describe(
						"The count exceeded its request budget or row cap; a cached value or lower bound is shown.",
					),
			}),
		),

	// ---- Audit (read-only exact memory fact inspection) ----
	audit: oc
		.route({
			description: "Inspect exact memory facts and their stored details.",
			method: "POST",
			path: "/memory/audit",
			tags: ["memory-graph"],
		})
		.input(MemoryGraphAuditInputSchema)
		.output(MemoryGraphAuditOutputSchema),

	// ---- Learn (store new knowledge) ----
	learn: oc
		.route({
			description: "Store a new fact or observation in the memory graph.",
			method: "POST",
			path: "/memory/learn",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				content: z.string().min(1).describe("The knowledge to store"),
				summary: z
					.string()
					.optional()
					.describe("Short summary for quick recall"),
				domain: z
					.string()
					.describe("Knowledge domain (e.g., drizzle, product)"),
				factType: FactTypeSchema,
				tediId: z.string().optional().describe("Scope to specific tedi"),
				visibility: VisibilitySchema.optional().describe(
					"Visibility level (auto-set if omitted: private when tediId present, org when not)",
				),
				confidence: z
					.number()
					.min(0)
					.max(1)
					.optional()
					.default(0.8)
					.describe("Confidence level 0.0-1.0 (default 0.8)"),
				priority: PrioritySchema.optional().describe(
					"Priority level: core (protected from decay), active (default), background (deprioritized)",
				),
				source: z
					.string()
					.optional()
					.describe(
						"Structured source URI: doc://docs/mcp/runtime.md, api://klarna/search, conversation://session-123",
					),
				sourceSessionId: z.string().optional(),
				sourceUrl: z.string().optional(),
				sourceHash: z
					.string()
					.optional()
					.describe(
						"SHA-256 hash of source content at learn time (for staleness detection)",
					),
				topicKey: z
					.string()
					.optional()
					.describe(
						"Stable key for state facts that should supersede stale versions",
					),
				memoryScope: MemoryScopeSchema.optional(),
				usePolicy: MemoryUsePolicySchema.optional(),
				reviewStatus: MemoryReviewStatusSchema.optional(),
				metadata: z.record(z.string(), z.unknown()).optional(),
				sourceEvidence: MemorySourceEvidenceSchema.optional().describe(
					"Request-only turn evidence for the memory-quality judgment; never stored",
				),
				// Optional: link to existing facts
				relatedTo: z
					.array(
						z.object({
							factId: z.string(),
							relationType: RelationTypeSchema,
							context: z.string().optional(),
						}),
					)
					.optional()
					.describe("Create edges to existing facts"),
			}),
		)
		.output(
			z.object({
				fact: FactSchema,
				edges: z.array(EdgeSchema),
				embeddingId: z.string().nullable().optional(),
				invalidated: z
					.array(
						z.object({
							factId: z.string(),
							summary: z.string().nullable(),
						}),
					)
					.optional()
					.describe(
						"Facts that were auto-invalidated because this new fact contradicts them",
					),
				deduplicated: z
					.boolean()
					.optional()
					.describe(
						"True if the content was an exact duplicate and the existing fact was boosted instead",
					),
			}),
		),

	// ---- Reflect (trigger consolidation) ----
	reflect: oc
		.route({
			description:
				"Review memories across a recent, full, or domain scope and consolidate facts and relationships.",
			method: "POST",
			path: "/memory/reflect",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				tediId: z.string().optional(),
				scope: z
					.enum(["full", "recent", "domain"])
					.optional()
					.default("recent"),
				domain: z.string().optional().describe("Required if scope=domain"),
			}),
		)
		.output(
			z.object({
				factsReviewed: z.number(),
				edgesCreated: z.number(),
				factsArchived: z.number(),
				confidenceUpdated: z.number(),
				summary: z.string(),
			}),
		),

	// ---- Domain management ----
	listDomains: oc
		.route({
			description: "List memory domains.",
			method: "GET",
			path: "/memory/domains",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.read" },
		})
		.output(z.object({ domains: z.array(DomainSchema) })),

	// ---- Assemble context ----
	assemble: oc
		.route({
			description:
				"Assemble a tedi’s memory context for a query within a token budget, with links to the source facts.",
			method: "POST",
			path: "/memory/assemble",
			tags: ["memory-graph"],
			mcp: { kind: "read", scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				query: z
					.string()
					.min(1)
					.describe("Natural language query to assemble context for"),
				tediId: z
					.string()
					.min(1)
					.describe("Tedi whose scoped memory context is assembled"),
				maxTokens: z.number().min(100).max(32000).optional().default(4000),
				domains: z
					.array(z.string())
					.optional()
					.describe("Filter by domain names"),
				factTypes: z
					.array(FactTypeSchema)
					.optional()
					.describe("Filter by fact types"),
			}),
		)
		.output(
			z.object({
				context: z
					.string()
					.describe("Structured context block ready for LLM consumption"),
				factCount: z.number(),
				sources: z.array(
					z.object({
						factId: z.string(),
						domain: z.string(),
						confidence: z.number(),
						provenance: RecallProvenanceSchema.optional(),
					}),
				),
			}),
		),

	// ---- Expertise ----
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
				scope: "mcp:memory.write",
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

	// ---- Promote ----
	promote: oc
		.route({
			description:
				"Change a fact’s visibility or priority, with optional changes to its topic and review status.",
			method: "POST",
			path: "/memory/promote",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(
			z.object({
				factId: z.string().describe("Fact to promote"),
				visibility: VisibilitySchema.describe("Target visibility level"),
				priority: PrioritySchema.optional().describe(
					"Set priority level (core: max 20 per domain, protected from decay)",
				),
				topicKey: z.string().optional(),
				usePolicy: MemoryUsePolicySchema.optional(),
				reviewStatus: MemoryReviewStatusSchema.optional(),
			}),
		)
		.output(
			z.object({
				fact: FactSchema,
			}),
		),

	// ---- Review (update lifecycle fields without promotion) ----
	review: oc
		.route({
			description: "Update a fact’s review and lifecycle fields.",
			method: "POST",
			path: "/memory/review",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
		})
		.input(MemoryGraphReviewInputSchema)
		.output(
			z.object({
				fact: FactSchema,
			}),
		),

	listRevisions: oc
		.route({
			method: "GET",
			path: "/memory/revisions",
			summary: "List organization fact revision receipts, newest first",
			mcp: { tool: "list_memory_graph_revisions", scope: "mcp:memory.read" },
		})
		.input(MemoryFactHistoryInputSchema)
		.output(MemoryRevisionHistorySchema),
	listRecentRevisions: oc
		.route({
			method: "GET",
			path: "/memory/revisions/recent",
			summary: "List recorded organization memory revisions, newest first",
			mcp: { endpointScope: true, scope: "mcp:memory.read" },
		})
		.input(RecentMemoryRevisionsInputSchema)
		.output(RecentMemoryRevisionsOutputSchema),
	importBundle: oc
		.route({
			method: "POST",
			path: "/memory/bundles/import",
			summary: "Import reviewed revisions into a workspace or tedi",
			mcp: { endpointScope: "mcp:memory.admin" },
		})
		.input(MemoryImportInputSchema)
		.output(MemoryImportOutputSchema),
	rollbackRevision: oc
		.route({
			method: "POST",
			path: "/memory/revisions/rollback",
			summary:
				"Restore a prior organization fact revision without inheriting its approval",
			mcp: {
				tool: "rollback_memory_graph_revision",
				scope: "mcp:memory.write",
			},
		})
		.input(MemoryFactRollbackInputSchema)
		.output(MemoryRevisionReceiptSchema),

	// ---- Reindex (admin: rebuild vector index from D1) ----
	reindex: oc
		.route({
			description:
				"Rebuild the memory search index. Use dry run to count affected records first.",
			method: "POST",
			path: "/memory/reindex",
			tags: ["memory-graph"],
			mcp: { scope: "mcp:memory.write" },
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

	...memoryGraphSynthesis,

	// ---- Feedback (retrieval→usage correlation) ----
	feedback: oc
		.route({
			description:
				"Record how retrieved facts were used or whether they were outdated, incorrect, or failed to help.",
			method: "POST",
			path: "/memory/feedback",
			tags: ["memory-graph"],
			mcp: {
				tool: "record_memory_feedback",
				renameFrom: "feedback_memory_graph",
				scope: "mcp:memory.write",
			},
		})
		.input(
			z.strictObject({
				factIds: z
					.array(z.string())
					.min(1)
					.max(50)
					.describe("IDs of facts to provide feedback on"),
				signal: MemoryFeedbackSignalSchema.describe(
					"Usage signal: used (fact influenced response), not_used (retrieved but unused), outdated (stale info), wrong (incorrect fact), failed (tool using this fact failed)",
				),
				tediId: z.string().optional().describe("Tedi providing feedback"),
				sessionId: z
					.string()
					.optional()
					.describe("Session where feedback was generated"),
			}),
		)
		.output(z.object({ updated: z.number() })),

	// ---- Graph DB queries and maintenance (Neo4j-powered) ----
	graph: oc.route({ tags: ["memory-graph"] }).router({
		...memoryGraphQueries,
		...memoryGraphMaintenance,
	}),

	optimize: memoryGraphOptimization,
});
