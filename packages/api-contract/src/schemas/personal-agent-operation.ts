import * as z from "zod";
import { PersonalAgentAttributionSchema } from "./personal-agent-session";

const OperationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);

/**
 * The approval a personal agent sends with a repeated tool call. Only the
 * operation, its revision and who approved are required: a malformed optional
 * member is dropped, never a reason to refuse the approval.
 */
export const PoppyApprovalSchema = z.object({
	operation_id: OperationIdSchema,
	revision: OperationIdSchema,
	approver: z.enum(["user", "agent"]),
	approved_at: z.number().int().nonnegative().optional().catch(undefined),
	input_type: z.string().min(1).max(64).optional().catch(undefined),
	reference: OperationIdSchema.optional().catch(undefined),
});

/** Operations version 3: one action, the exact terms and how long they hold. */
export const PoppyOperationSchema = z.object({
	operation_id: OperationIdSchema,
	revision: OperationIdSchema,
	terms: z.record(z.string(), z.json()),
	expires_at: z.string(),
});

/** The agent and user the edge verified for this request, never tool input. */
const PoppyOperationPrincipalSchema = PersonalAgentAttributionSchema.extend({
	userId: z.string().min(1).max(512),
	/** The signed-in account; absent in a signed-out Session. */
	accountSubject: z.string().min(1).max(512).optional(),
});
export type PoppyOperationPrincipal = z.infer<
	typeof PoppyOperationPrincipalSchema
>;

export const PersonalAgentOperationRequestSchema = z.object({
	organizationId: z.string().min(1),
	appId: z.string().min(1),
	toolId: z.string().min(1).max(256),
	/** Digest of the tool's current configuration; a changed tool needs a new approval. */
	toolConfigHash: z.string().regex(/^[a-f0-9]{64}$/),
	arguments: z.record(z.string(), z.json()),
	principal: PoppyOperationPrincipalSchema,
	approval: PoppyApprovalSchema.optional(),
});

/** What the personal agent was told the first time, without gateway metadata. */
export const PoppyOperationResponseSchema = z.object({
	content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
	structuredContent: z.json().optional(),
	isError: z.boolean().optional(),
});
export type PoppyOperationResponse = z.infer<
	typeof PoppyOperationResponseSchema
>;

export const PersonalAgentOperationResultSchema = z.discriminatedUnion(
	"status",
	[
		z.object({ status: z.literal("not_offered") }),
		z.object({ status: z.literal("account_required") }),
		z.object({
			status: z.literal("approval_required"),
			action: z.string(),
			operation: PoppyOperationSchema,
		}),
		z.object({
			status: z.literal("perform"),
			approvalRequestId: z.string(),
			attempt: z.number().int().positive(),
			/** Sent to the system that performs the action, on every attempt. */
			idempotencyKey: z.string(),
			approvedAt: z.string(),
			approver: PoppyApprovalSchema.shape.approver,
		}),
		z.object({
			status: z.literal("answered"),
			response: PoppyOperationResponseSchema,
		}),
		z.object({ status: z.literal("outcome_unknown") }),
	],
);

/**
 * `performed` and `refused` are answers from the system that performs the
 * action. `not_started` means it never got the request; `unknown` means it may
 * have acted.
 */
export const PoppyOperationOutcomeSchema = z.enum([
	"performed",
	"refused",
	"not_started",
	"unknown",
]);
export type PoppyOperationOutcome = z.infer<typeof PoppyOperationOutcomeSchema>;

export const PersonalAgentOperationSettlementSchema = z.object({
	organizationId: z.string().min(1),
	appId: z.string().min(1),
	approvalRequestId: z.string().min(1).max(256),
	attempt: z.number().int().positive(),
	outcome: PoppyOperationOutcomeSchema,
	response: PoppyOperationResponseSchema.optional(),
	principal: PoppyOperationPrincipalSchema,
});
export const PersonalAgentOperationSettlementResultSchema = z.object({
	settled: z.boolean(),
});
