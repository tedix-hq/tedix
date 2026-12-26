import * as z from "zod";
import { JsonValueSchema } from "./common";
import {
	FactTypeSchema,
	MemoryReviewStatusSchema,
	MemoryUsePolicySchema,
	PrioritySchema,
	SearchResultSchema,
	VisibilitySchema,
} from "./memory-graph";

export const MemoryGraphSearchInputSchema = z
	.strictObject({
		recordAccess: z
			.literal(false)
			.optional()
			.describe(
				"Skip optional recall access metrics; results and access checks are unchanged",
			),
		rerank: z
			.literal(false)
			.optional()
			.describe(
				"Skip the model that reorders the results; faster, and the matching facts keep their combined ranking",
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

export const MemoryGraphSearchOutputSchema = z.object({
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
});

export const MemoryGraphAuditInputSchema = z.object({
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
	metadata: JsonValueSchema,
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

export const MemoryGraphAuditOutputSchema = z.object({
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
