import * as z from "zod";
import { JsonValueSchema } from "./common";
import {
	EdgeSchema,
	FactSchema,
	FactTypeSchema,
	MemoryReviewStatusSchema,
	MemoryScopeSchema,
	MemorySourceEvidenceSchema,
	MemoryUsePolicySchema,
	PrioritySchema,
	RelationTypeSchema,
	VisibilitySchema,
} from "./memory-graph";

export const MemoryGraphLearnInputSchema = z.object({
	content: z.string().min(1).describe("The knowledge to store"),
	summary: z.string().optional().describe("Short summary for quick recall"),
	domain: z.string().describe("Knowledge domain (e.g., drizzle, product)"),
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
			"Structured source URI. For a saved Tedix document, use doc://<output UUID>?revision=<saved revision number>, omitting the query when the revision is unknown. Other examples: doc://docs/mcp/runtime.md, api://klarna/search, conversation://session-123.",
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
	metadata: z.record(z.string(), JsonValueSchema).optional(),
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
});

export const MemoryGraphLearnOutputSchema = z.object({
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
});
