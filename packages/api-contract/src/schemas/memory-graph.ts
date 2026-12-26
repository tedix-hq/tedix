import * as z from "zod";
import { MEMORY_FACT_TYPES, MEMORY_FEEDBACK_SIGNALS } from "../constants/enums";
import { JsonValueSchema } from "./common";
import { MemoryRevisionIdSchema } from "./memory-revision";

export const ASK_MEMORY_ENTRY = "tedix:app/ask-memory";
export const MEMORY_QUESTION_MAX_LENGTH = 2_000;

export const MemoryQuestionInputSchema = z.strictObject({
	question: z.string().trim().min(1).max(MEMORY_QUESTION_MAX_LENGTH),
});

export const MemoryQuestionOutputSchema = z.strictObject({
	answer: z.string().nullable(),
	/** The facts and recorded decisions the answer relies on. */
	citations: z.array(
		z.strictObject({
			kind: z.enum(["fact", "decision"]),
			id: z.string(),
			excerpt: z.string(),
		}),
	),
});

const MemoryFactRevisionTargetSchema = z.strictObject({
	factId: z.string().trim().min(1).max(128),
});

export const MemoryFactHistoryInputSchema =
	MemoryFactRevisionTargetSchema.extend({
		beforeRevision: z.number().int().positive().optional(),
		limit: z.number().int().min(1).max(100).default(20),
	});

export const RecentMemoryRevisionsInputSchema = z.strictObject({
	limit: z.number().int().min(1).max(100).default(20),
});

export const RecentMemoryRevisionsOutputSchema = z.object({
	revisions: z.array(
		z.object({
			factId: z.string(),
			factPreview: z.string(),
			revisionId: MemoryRevisionIdSchema,
			revision: z.number().int().positive(),
			writtenAt: z.string(),
			actorId: z.string(),
			actorKind: z.string(),
			source: z.string(),
		}),
	),
});

export const MemoryFactRollbackInputSchema =
	MemoryFactRevisionTargetSchema.extend({
		revisionId: MemoryRevisionIdSchema,
	});

/** Ownership is separate from a fact's visibility, memoryScope and usePolicy. */
export const MemoryOwnerScopeSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("organization"),
		organizationId: z
			.string()
			.refine((value) => value.trim().length > 0, "Owner ID must be non-empty"),
	}),
	z.strictObject({
		kind: z.literal("workspace"),
		organizationId: z
			.string()
			.refine((value) => value.trim().length > 0, "Owner ID must be non-empty"),
		workspaceId: z
			.string()
			.refine((value) => value.trim().length > 0, "Owner ID must be non-empty"),
	}),
	z.strictObject({
		kind: z.literal("personal"),
		organizationId: z
			.string()
			.refine((value) => value.trim().length > 0, "Owner ID must be non-empty"),
		principalId: z
			.string()
			.refine((value) => value.trim().length > 0, "Owner ID must be non-empty"),
	}),
]);
export type MemoryOwnerScope = z.infer<typeof MemoryOwnerScopeSchema>;

// ============================================================================
// Enums
// ============================================================================

export const FactTypeSchema = z.enum(MEMORY_FACT_TYPES);
export type FactType = z.infer<typeof FactTypeSchema>;

export const MemoryFeedbackSignalSchema = z.enum(MEMORY_FEEDBACK_SIGNALS);
export type MemoryFeedbackSignal = z.infer<typeof MemoryFeedbackSignalSchema>;

export const RelationTypeSchema = z.enum([
	"caused_by",
	"contradicts",
	"supersedes",
	"applies_to",
	"learned_from",
	"requires",
	"related_to",
	"promoted_from",
]);
export type RelationType = z.infer<typeof RelationTypeSchema>;

export const PrioritySchema = z.enum(["core", "active", "background"]);
export type Priority = z.infer<typeof PrioritySchema>;

export const VisibilitySchema = z.enum(["private", "shared", "org"]);
export type Visibility = z.infer<typeof VisibilitySchema>;

export const MemoryScopeSchema = z.enum([
	"org",
	"tedi",
	"kernel",
	"session",
	"graph",
]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryUsePolicySchema = z.enum([
	"can_use_as_instruction",
	"can_use_as_evidence",
	"requires_user_confirmation",
	"do_not_inject_automatically",
]);
export type MemoryUsePolicy = z.infer<typeof MemoryUsePolicySchema>;

export const MemoryReviewStatusSchema = z.enum([
	"pending",
	"confirmed",
	"evidence_only",
	"restricted",
	"stale",
	"disputed",
	"rejected",
	"superseded",
]);
export type MemoryReviewStatus = z.infer<typeof MemoryReviewStatusSchema>;

/** Per-part caps; together they keep the judged bundle under 8k characters. */
export const MEMORY_SOURCE_EVIDENCE_LIMITS = {
	userTurnChars: 3_000,
	assistantReplyChars: 4_000,
	toolReceipts: 16,
	toolNameChars: 48,
} as const;

/**
 * What the after-turn Observer saw when it wrote a fact: the user turn, the
 * assistant reply and content-free tool receipts. Request-only evidence for
 * the memory-quality judgment; the API never persists it.
 */
export const MemorySourceEvidenceSchema = z.object({
	userTurn: z.string().max(MEMORY_SOURCE_EVIDENCE_LIMITS.userTurnChars),
	assistantReply: z
		.string()
		.max(MEMORY_SOURCE_EVIDENCE_LIMITS.assistantReplyChars)
		.optional(),
	toolReceipts: z
		.array(
			z.object({
				tool: z
					.string()
					.min(1)
					.max(MEMORY_SOURCE_EVIDENCE_LIMITS.toolNameChars),
				outcome: z.enum(["succeeded", "failed", "unavailable", "unknown"]),
			}),
		)
		.max(MEMORY_SOURCE_EVIDENCE_LIMITS.toolReceipts)
		.optional(),
});
export type MemorySourceEvidence = z.infer<typeof MemorySourceEvidenceSchema>;

export const ExpertiseLevelSchema = z.enum([
	"novice",
	"familiar",
	"proficient",
	"expert",
]);
export type ExpertiseLevel = z.infer<typeof ExpertiseLevelSchema>;

export const GapSeveritySchema = z.enum(["critical", "moderate", "minor"]);
export type GapSeverity = z.infer<typeof GapSeveritySchema>;

export const GapDetectedBySchema = z.enum([
	"failure",
	"self_test",
	"comparison",
	"reflection",
	"human",
	"boundary",
]);
export type GapDetectedBy = z.infer<typeof GapDetectedBySchema>;

export const CuriositySourceSchema = z.enum([
	"gap_detection",
	"adjacent_domain",
	"cross_tedi",
	"human_request",
	"self_test",
	"reflection",
]);
export type CuriositySource = z.infer<typeof CuriositySourceSchema>;

export const CuriosityStatusSchema = z.enum([
	"queued",
	"exploring",
	"completed",
	"deferred",
]);
export type CuriosityStatus = z.infer<typeof CuriosityStatusSchema>;

// ============================================================================
// Object schemas
// ============================================================================

export const FactSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	tediId: z.string().nullable().optional(),
	domainId: z.string().nullable().optional(),
	content: z.string(),
	summary: z.string().nullable().optional(),
	factType: FactTypeSchema,
	confidence: z.number().min(0).max(1),
	validFrom: z.string().nullable().optional(),
	validTo: z.string().nullable().optional(),
	status: z.enum(["probation", "active"]).nullable().optional(),
	source: z.string().nullable().optional(),
	sourceSessionId: z.string().nullable().optional(),
	sourceUrl: z.string().nullable().optional(),
	sourceHash: z.string().nullable().optional(),
	embeddingId: z.string().nullable().optional(),
	topicKey: z.string().nullable().optional(),
	memoryScope: MemoryScopeSchema.nullable().optional(),
	usePolicy: MemoryUsePolicySchema.nullable().optional(),
	reviewStatus: MemoryReviewStatusSchema.nullable().optional(),
	priority: PrioritySchema.nullable().optional(),
	visibility: VisibilitySchema.nullable().optional(),
	promotedFrom: z.string().nullable().optional(),
	promotedAt: z.string().nullable().optional(),
	metadata: z.record(z.string(), JsonValueSchema).nullable().optional(),
	lastVerifiedAt: z.string().nullable().optional(),
	lastAccessedAt: z.string().nullable().optional(),
	accessCount: z.number(),
	usageCount: z.number(),
	archivedAt: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type Fact = z.infer<typeof FactSchema>;

export const EdgeSchema = z.object({
	id: z.string(),
	sourceFactId: z.string(),
	targetFactId: z.string(),
	relationType: RelationTypeSchema,
	strength: z.number().min(0).max(1),
	context: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
});
export type Edge = z.infer<typeof EdgeSchema>;

export const DomainSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	name: z.string(),
	parentId: z.string().nullable().optional(),
	description: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
});
export type Domain = z.infer<typeof DomainSchema>;

export const RecallProvenanceSchema = z.object({
	arms: z.array(
		z.object({
			arm: z.enum(["lexical", "semantic", "graph", "temporal"]),
			rank: z.number(),
			score: z.number(),
		}),
	),
	fusionScore: z.number(),
	rerankScore: z.number().optional(),
	replacesFactIds: z.array(z.string()).optional(),
});

export const SearchResultSchema = z.object({
	factId: z.string(),
	score: z.number(),
	provenance: RecallProvenanceSchema.optional(),
	fact: FactSchema.optional(),
	relatedFacts: z.array(FactSchema).optional(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const CuriosityItemSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	organizationId: z.string(),
	topic: z.string(),
	domain: z.string(),
	reason: z.string(),
	priority: z.number(),
	source: CuriositySourceSchema,
	status: CuriosityStatusSchema,
	factsLearned: z.number(),
	gapsFound: z.number(),
	completedAt: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type CuriosityItem = z.infer<typeof CuriosityItemSchema>;

export const MemoryHealthSchema = z.object({
	totalFacts: z.number(),
	activeFacts: z.number(),
	archivedFacts: z.number(),
	totalGaps: z.number(),
	totalOpinions: z.number(),
	totalEdges: z.number(),
	totalDomains: z.number(),
	avgConfidence: z.number(),
	orphanRatio: z.number(),
	staleFacts: z.number(),
	contradictions: z.number(),
	curiosityQueue: z.object({
		queued: z.number(),
		exploring: z.number(),
		completedTotal: z.number(),
	}),
});
export type MemoryHealth = z.infer<typeof MemoryHealthSchema>;

export const MEMORY_HEALTH_FINDING_KINDS = [
	"unused",
	"stale_in_use",
	"duplicate",
	"contradiction",
	"orphan",
] as const;

/** One record named by a finding, with the provenance behind "why we believe this". */
export const MemoryHealthFindingSampleSchema = z.object({
	factId: z.string(),
	tediId: z.string().nullable(),
	text: z.string(),
	/** Plain-English reason this record is in the finding. */
	detail: z.string(),
	confidence: z.number(),
	source: z.string().nullable(),
	sourceUrl: z.string().nullable(),
	sourceSessionId: z.string().nullable(),
	reviewStatus: z.string().nullable(),
	createdAt: z.string().nullable(),
	lastVerifiedAt: z.string().nullable(),
	lastAccessedAt: z.string().nullable(),
});
export type MemoryHealthFindingSample = z.infer<
	typeof MemoryHealthFindingSampleSchema
>;

export const MemoryHealthFindingSchema = z.object({
	kind: z.enum(MEMORY_HEALTH_FINDING_KINDS),
	/** Exact count up to `cap`; when `capped`, the true number is at least `count`. */
	count: z.number().int().nonnegative(),
	capped: z.boolean(),
	samples: z.array(MemoryHealthFindingSampleSchema),
});
export type MemoryHealthFinding = z.infer<typeof MemoryHealthFindingSchema>;

export const MemoryHealthFindingsSchema = z.object({
	checkedAt: z.string(),
	unusedDays: z.number().int(),
	staleDays: z.number().int(),
	/** Orphans are measured over this many most recently updated active facts. */
	orphanWindow: z.number().int(),
	/** What "unused" meant for this report, including the read-tracking caveat. */
	note: z.string(),
	findings: z.array(MemoryHealthFindingSchema),
	graphLayer: z.object({
		/** Whether a Neo4j projection is configured. D1 is canonical either way. */
		configured: z.boolean(),
	}),
});
export type MemoryHealthFindings = z.infer<typeof MemoryHealthFindingsSchema>;
