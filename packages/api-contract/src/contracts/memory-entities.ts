import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";

export const MemoryEntityTypeSchema = z.enum([
	"person",
	"organization",
	"product",
	"service",
	"tool",
	"api",
	"repository",
	"document",
	"domain",
	"location",
	"event",
	"concept",
	"other",
]);

export const MemoryEntityActorTypeSchema = z.enum([
	"user",
	"tedi",
	"service",
	"api_key",
	"external_agent",
	"system",
]);

const JsonRecordSchema = z.record(z.string(), z.unknown());
const TimestampSchema = z.string().min(1);

export const MemoryEntitySchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid(),
	entityType: MemoryEntityTypeSchema,
	displayName: z.string(),
	normalizedName: z.string(),
	status: z.enum(["active", "merged", "deprecated"]),
	mergedIntoEntityId: z.uuid().nullable(),
	version: z.number().int().nonnegative(),
	createdAt: TimestampSchema,
	updatedAt: TimestampSchema,
});

export const MemoryEntityMentionSchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid(),
	occurrenceKey: z.string(),
	sourceFactId: z.uuid().nullable(),
	sourceUri: z.string().nullable(),
	sourceContentHash: z.string().nullable(),
	sourceSessionId: z.string().nullable(),
	sourceRunId: z.string().nullable(),
	surfaceForm: z.string(),
	normalizedForm: z.string(),
	proposedType: MemoryEntityTypeSchema,
	charStart: z.number().int().nonnegative().nullable(),
	charEnd: z.number().int().positive().nullable(),
	extractor: z.string(),
	extractorVersion: z.string(),
	modelId: z.string().nullable(),
	harnessVersionId: z.string().nullable(),
	confidence: z.number().min(0).max(1),
	evidence: JsonRecordSchema,
	createdAt: TimestampSchema,
});

export const MemoryEntityResolutionHeadSchema = z.object({
	mentionId: z.uuid(),
	organizationId: z.uuid(),
	version: z.number().int().nonnegative(),
	currentResolutionId: z.uuid().nullable(),
	currentEntityId: z.uuid().nullable(),
	lastDecisionId: z.uuid().nullable(),
	updatedAt: TimestampSchema,
});

export const MemoryEntityResolutionSchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid(),
	mentionId: z.uuid(),
	entityId: z.uuid().nullable(),
	decisionId: z.uuid(),
	resolutionKind: z.enum(["linked", "unresolved"]),
	status: z.enum(["active", "revoked"]),
	confidence: z.number().min(0).max(1),
	validFrom: TimestampSchema,
	validTo: TimestampSchema.nullable(),
	createdAt: TimestampSchema,
});

const ResolutionInverseSchema = z.object({
	entityId: z.uuid().nullable(),
	resolutionId: z.uuid().nullable(),
	confidence: z.number().min(0).max(1).nullable(),
});

export const MemoryEntityResolutionDecisionSchema = z.object({
	id: z.uuid(),
	organizationId: z.uuid(),
	clientProposalKey: z.string(),
	operation: z.enum([
		"link_mention",
		"reassign_mention",
		"link_alias",
		"merge_entities",
		"split_entity",
		"rollback",
	]),
	mentionId: z.uuid().nullable(),
	aliasId: z.uuid().nullable(),
	sourceEntityId: z.uuid().nullable(),
	targetEntityId: z.uuid().nullable(),
	status: z.enum(["proposed", "accepted", "rejected"]),
	confidence: z.number().min(0).max(1),
	rationale: z.string(),
	evidence: JsonRecordSchema,
	proposedByType: MemoryEntityActorTypeSchema,
	proposedById: z.string(),
	reviewedByType: MemoryEntityActorTypeSchema.nullable(),
	reviewedById: z.string().nullable(),
	reviewRationale: z.string().nullable(),
	sourceRunId: z.string().nullable(),
	expectedMentionVersion: z.number().int().nonnegative(),
	expectedHeadDecisionId: z.uuid().nullable(),
	expectedEntityVersion: z.number().int().nonnegative().nullable(),
	version: z.number().int().nonnegative(),
	supersedesDecisionId: z.uuid().nullable(),
	rollbackOfDecisionId: z.uuid().nullable(),
	inverse: ResolutionInverseSchema,
	proposedAt: TimestampSchema,
	reviewedAt: TimestampSchema.nullable(),
	appliedAt: TimestampSchema.nullable(),
});

export const MemoryEntityMentionStateSchema = z.object({
	mention: MemoryEntityMentionSchema,
	head: MemoryEntityResolutionHeadSchema,
	currentResolution: MemoryEntityResolutionSchema.nullable(),
	history: z.array(MemoryEntityResolutionDecisionSchema),
});

const EntityCandidateSchema = z.object({
	entity: MemoryEntitySchema,
	matchedBy: z.enum(["canonical", "alias"]),
	aliasId: z.uuid().nullable(),
});

const ProposalInputSchema = z.object({
	decisionId: z.uuid(),
	clientProposalKey: z.string().trim().min(1).max(240),
	mentionId: z.uuid(),
	targetEntityId: z.uuid(),
	confidence: z.number().min(0).max(1),
	rationale: z.string().trim().min(1).max(8_000),
	evidence: JsonRecordSchema.optional(),
	sourceRunId: z.string().trim().min(1).max(240).optional(),
});

const MergeProposalInputSchema = ProposalInputSchema.omit({
	mentionId: true,
})
	.extend({
		operation: z.literal("merge_entities"),
		sourceEntityId: z.uuid(),
	})
	.strict();

export const MemoryEntityResolutionProposalSchema = z.object({
	decision: MemoryEntityResolutionDecisionSchema,
	mention: MemoryEntityMentionSchema.nullable(),
	candidateEntity: MemoryEntitySchema.nullable(),
	currentEntity: MemoryEntitySchema.nullable(),
});

const PageInputSchema = z.object({
	limit: z.number().int().min(1).max(100).default(25),
	cursor: z.string().trim().min(1).max(500).optional(),
});

export const RecordMemoryEntityMentionInputSchema = z
	.object({
		mentionId: z.uuid(),
		occurrenceKey: z.string().trim().min(1).max(500),
		sourceFactId: z.uuid().optional(),
		sourceUri: z.string().trim().min(1).max(4_000).optional(),
		sourceContentHash: z.string().trim().min(1).max(256).optional(),
		sourceSessionId: z.string().trim().min(1).max(240).optional(),
		sourceRunId: z.string().trim().min(1).max(240).optional(),
		surfaceForm: z.string().min(1).max(1_000),
		normalizedForm: z.string().trim().min(1).max(1_000).optional(),
		proposedType: MemoryEntityTypeSchema,
		charStart: z.number().int().nonnegative().optional(),
		charEnd: z.number().int().positive().optional(),
		extractor: z.string().trim().min(1).max(200),
		extractorVersion: z.string().trim().min(1).max(200),
		modelId: z.string().trim().min(1).max(240).optional(),
		harnessVersionId: z.string().trim().min(1).max(240).optional(),
		confidence: z.number().min(0).max(1),
		evidence: JsonRecordSchema.optional(),
	})
	.refine(
		(input) =>
			(input.charStart === undefined && input.charEnd === undefined) ||
			(input.charStart !== undefined &&
				input.charEnd !== undefined &&
				input.charEnd > input.charStart),
		{
			message:
				"charStart and charEnd must be supplied together and charEnd must be greater",
			path: ["charEnd"],
		},
	);

export const ReviewMemoryEntityResolutionInputSchema = z
	.object({
		decisionId: z.uuid(),
		expectedDecisionVersion: z.number().int().nonnegative(),
		outcome: z.enum(["accept", "reject"]),
		reviewRationale: z.string().trim().min(1).max(8_000),
		resolutionId: z.uuid().optional(),
	})
	.refine(
		(input) => input.outcome === "reject" || input.resolutionId !== undefined,
		{
			message: "resolutionId is required when accepting",
			path: ["resolutionId"],
		},
	);

export const memoryEntitiesContract = oc
	.route({ tags: ["memory-entities"], prefix: "/memory/entities" })
	.errors(baseErrors)
	.router({
		listEntities: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,
				summary: "List governed memory entities",
				description:
					"Organization scoped, in stable id order. Pass nextCursor back as cursor to read the next page.",
				mcp: {
					tool: "list_memory_entities",
					kind: "read",
					scope: "mcp:memory.read",
				},
			})
			.input(
				PageInputSchema.extend({
					entityType: MemoryEntityTypeSchema.optional(),
					status: z.enum(["active", "merged", "deprecated"]).optional(),
				}).strict(),
			)
			.output(
				z.object({
					entities: z.array(MemoryEntitySchema),
					nextCursor: z.string().nullable(),
				}),
			),

		getEntity: oc
			.route({
				method: "GET",
				path: "/{entityId}",
				summary: "Get one governed memory entity",
				mcp: {
					tool: "get_memory_entity",
					kind: "read",
					scope: "mcp:memory.read",
				},
			})
			.input(z.object({ entityId: z.uuid() }))
			.output(MemoryEntitySchema),

		createEntity: oc
			.route({
				method: "POST",
				path: "" as `/${string}`,
				summary: "Create a canonical governed memory entity",
				description:
					"Owner/admin or an explicitly admin-scoped accountable tedi only. D1 is canonical; projection is queued durably.",
				successStatus: 201,
				mcp: {
					hidden: true,
					retired: true,
					tool: "create_memory_entity",
					kind: "write",
					scope: "mcp:memory.admin",
				},
			})
			.input(
				z.object({
					entityId: z.uuid().optional(),
					entityType: MemoryEntityTypeSchema,
					displayName: z.string().trim().min(1).max(500),
					normalizedName: z.string().trim().min(1).max(500).optional(),
				}),
			)
			.output(MemoryEntitySchema),

		recordMention: oc
			.route({
				method: "POST",
				path: "/mentions",
				summary: "Record immutable entity-mention evidence",
				description:
					"Idempotent by occurrence key and mention id. A mention is evidence, never an automatic canonical link.",
				successStatus: 201,
				mcp: {
					tool: "record_entity_mention",
					kind: "write",
					scope: "mcp:memory.write",
				},
			})
			.input(RecordMemoryEntityMentionInputSchema)
			.output(MemoryEntityMentionSchema),

		listCandidates: oc
			.route({
				method: "GET",
				path: "/candidates",
				summary: "List exact canonical-name and confirmed-alias candidates",
				description:
					"Deterministic exact normalization only; semantic candidates do not bypass governed review.",
				mcp: {
					tool: "list_entity_candidates",
					kind: "read",
					scope: "mcp:memory.read",
				},
			})
			.input(
				z.strictObject({
					surface: z.string().trim().min(1).max(1_000),
					entityType: MemoryEntityTypeSchema.optional(),
					limit: z.number().int().min(1).max(100).default(25),
				}),
			)
			.output(z.object({ candidates: z.array(EntityCandidateSchema) })),

		proposeResolution: oc
			.route({
				method: "POST",
				path: "/resolutions/proposals",
				summary: "Propose a mention link, reassignment, or entity merge",
				description:
					"Records evidence only. A different governance principal must accept it before canonical state changes.",
				successStatus: 201,
				mcp: {
					tool: "propose_entity_resolution",
					kind: "write",
					scope: "mcp:memory.write",
				},
			})
			.input(z.union([MergeProposalInputSchema, ProposalInputSchema]))
			.output(MemoryEntityResolutionDecisionSchema),

		proposeResolutionRollback: oc
			.route({
				method: "POST",
				path: "/resolutions/rollback-proposals",
				summary: "Propose append-only rollback of the current resolution",
				successStatus: 201,
				mcp: {
					tool: "propose_entity_resolution_rollback",
					kind: "write",
					scope: "mcp:memory.write",
				},
			})
			.input(
				z.object({
					decisionId: z.uuid(),
					clientProposalKey: z.string().trim().min(1).max(240),
					rollbackOfDecisionId: z.uuid(),
					rationale: z.string().trim().min(1).max(8_000),
					evidence: JsonRecordSchema.optional(),
					sourceRunId: z.string().trim().min(1).max(240).optional(),
				}),
			)
			.output(MemoryEntityResolutionDecisionSchema),

		listResolutionProposals: oc
			.route({
				method: "GET",
				path: "/resolutions/proposals",
				summary: "List resolution proposals waiting for review, newest first",
				description:
					"Owner/admin or an explicitly admin-scoped accountable tedi only. Each item carries the decision (id, version, proposer), its mention, the candidate entity and the mention's current entity. Review one with reviewResolution using decision.id and decision.version.",
				mcp: {
					tool: "list_entity_resolution_proposals",
					kind: "read",
					scope: "mcp:memory.admin",
					endpointScope: true,
					approvedMachineScopes: ["mcp:memory.admin"],
				},
			})
			.input(PageInputSchema.strict())
			.output(
				z.object({
					proposals: z.array(MemoryEntityResolutionProposalSchema),
					nextCursor: z.string().nullable(),
				}),
			),

		reviewResolution: oc
			.route({
				method: "POST",
				path: "/resolutions/{decisionId}/review",
				summary: "Independently accept or reject a resolution proposal",
				description:
					"Owner/admin or an explicitly admin-scoped accountable tedi only. Proposer and reviewer must differ.",
				mcp: {
					tool: "review_entity_resolution",
					kind: "destructive",
					scope: "mcp:memory.admin",
					endpointScope: true,
					approvedMachineScopes: ["mcp:memory.admin"],
				},
			})
			.input(ReviewMemoryEntityResolutionInputSchema)
			.output(
				z.object({
					decision: MemoryEntityResolutionDecisionSchema,
					resolution: MemoryEntityResolutionSchema.nullable(),
					idempotent: z.boolean(),
				}),
			),

		listEntityMergeHistory: oc
			.route({
				method: "GET",
				path: "/{entityId}/merge-history",
				summary: "List merge decisions involving an entity, newest first",
				mcp: {
					tool: "list_entity_merge_history",
					kind: "read",
					scope: "mcp:memory.read",
				},
			})
			.input(PageInputSchema.extend({ entityId: z.uuid() }).strict())
			.output(
				z.object({
					proposals: z.array(MemoryEntityResolutionProposalSchema),
					nextCursor: z.string().nullable(),
				}),
			),

		getMentionResolution: oc
			.route({
				method: "GET",
				path: "/mentions/{mentionId}/resolution",
				summary: "Get a mention, current resolution, and decision history",
				mcp: {
					hidden: true,
					retired: true,
					tool: "get_entity_resolution",
					kind: "read",
					scope: "mcp:memory.read",
				},
			})
			.input(
				z.object({
					mentionId: z.uuid(),
					historyLimit: z.number().int().min(1).max(200).default(100),
				}),
			)
			.output(MemoryEntityMentionStateSchema),
	});

export type MemoryEntitiesContract = typeof memoryEntitiesContract;
