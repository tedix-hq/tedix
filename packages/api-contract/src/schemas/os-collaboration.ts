import * as z from "zod";
import { JsonValueSchema } from "./common";

/** Principal kind recorded on every Tedix OS row for accountability. */
export const OsCreatedByKindSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
	"service",
]);

export type OsCreatedByKind = z.infer<typeof OsCreatedByKindSchema>;

export const OsDerivedResourceAccessSchema = z
	.object({
		workspaceResourceId: z.string().uuid(),
		workspaceId: z.string().uuid(),
		providerId: z.string().trim().min(1).max(160),
		resourceType: z.string().trim().min(1).max(160),
		providerResourceId: z.string().trim().min(1).max(1000),
		connectionScope: z.enum(["tenant", "user"]),
		personalOwnerUserId: z.string().min(1).optional(),
		connectionInstanceId: z.string().uuid().optional(),
		delegationId: z.string().uuid().optional(),
		toolIds: z.array(z.string().min(1).max(200)).max(50).optional(),
		requiredScopes: z.array(z.string().trim().min(1).max(300)).max(50),
		operations: z.array(z.string().trim().min(1).max(160)).max(50),
	})
	.strict()
	.refine(
		(source) =>
			source.connectionScope !== "user" ||
			Boolean(
				source.personalOwnerUserId &&
				source.connectionInstanceId &&
				source.delegationId &&
				source.toolIds?.length,
			),
		{ message: "Personal source requires exact owner, account and consent" },
	);

/** Immutable, secret-free access requirements inherited by derived bytes. */
export type OsDerivedResourceAccess = z.infer<
	typeof OsDerivedResourceAccessSchema
>;
export const OsDerivedAccessEnvelopeSchema = z
	.object({
		version: z.literal(1),
		sources: z.array(OsDerivedResourceAccessSchema).max(25),
	})
	.strict();
export type OsDerivedAccessEnvelope = z.infer<
	typeof OsDerivedAccessEnvelopeSchema
>;

export const OsCollaborationDocumentTypeSchema = z.enum(["gadget", "output"]);
export const OsCollaborationProposalStatusSchema = z.enum([
	"open",
	"accepted",
	"rejected",
	"merged",
]);
export const OsCollaborationSourceKindSchema = z.enum([
	"user",
	"chat",
	"run",
	"agent_session",
]);

/**
 * Durable review record for an agent-authored Canvas proposal. `content` is a
 * preview pinned to `baseRevisionId`; it is never canonical until `merge`
 * appends `resultRevisionId` through the ordinary immutable revision chain.
 */
export const OsCollaborationProposalSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	workspaceId: z.string().uuid(),
	documentType: OsCollaborationDocumentTypeSchema,
	documentId: z.string().uuid(),
	baseRevisionId: z.string().uuid(),
	baseRevision: z.number().int().positive(),
	status: OsCollaborationProposalStatusSchema,
	sourceKind: OsCollaborationSourceKindSchema,
	sourceId: z.string(),
	content: JsonValueSchema,
	sequence: z.number().int().nonnegative(),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	decisionRationale: z
		.string()
		.nullable()
		.describe(
			"Acceptance or rejection rationale; null while the proposal is open",
		),
	decisionEvidenceRefs: z.array(z.string()),
	decidedByKind: OsCreatedByKindSchema.nullable().describe(
		"Accountable decision principal kind; null while the proposal is open",
	),
	decidedById: z
		.string()
		.nullable()
		.describe(
			"Accountable decision principal id; null while the proposal is open",
		),
	decidedAt: z
		.string()
		.nullable()
		.describe("Decision timestamp; null while the proposal is open"),
	mergeRationale: z
		.string()
		.nullable()
		.describe("Immutable merge rationale; null until a merge succeeds"),
	mergeEvidenceRefs: z.array(z.string()),
	mergedByKind: OsCreatedByKindSchema.nullable().describe(
		"Accountable merge principal kind; null until a merge succeeds",
	),
	mergedById: z
		.string()
		.nullable()
		.describe("Accountable merge principal id; null until a merge succeeds"),
	mergedAt: z
		.string()
		.nullable()
		.describe("Immutable merge timestamp; null until a merge succeeds"),
	resultRevisionId: z
		.string()
		.uuid()
		.nullable()
		.describe("Appended immutable revision id; null until a merge succeeds"),
	resultRevision: z
		.number()
		.int()
		.positive()
		.nullable()
		.describe(
			"Appended immutable revision number; null until a merge succeeds",
		),
});

export type OsCollaborationDocumentType = z.infer<
	typeof OsCollaborationDocumentTypeSchema
>;
export type OsCollaborationProposalStatus = z.infer<
	typeof OsCollaborationProposalStatusSchema
>;
export type OsCollaborationSourceKind = z.infer<
	typeof OsCollaborationSourceKindSchema
>;
export type OsCollaborationProposal = z.infer<
	typeof OsCollaborationProposalSchema
>;
