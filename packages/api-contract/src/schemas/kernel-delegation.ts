import * as z from "zod";
import { ExecutionRequirementSchema } from "./execution-requirement";
import { StewardCloseoutTargetsSchema } from "./steward-closeout";

const RuntimeMetadataSchema = z.record(z.string(), z.unknown());

export const DelegationWorkOrderStatusSchema = z.enum([
	"draft",
	"requires_approval",
	"approved_waiting_certified_dispatch",
	"dispatched",
	"completed",
	"failed",
	"rejected",
]);
export type DelegationWorkOrderStatus = z.infer<
	typeof DelegationWorkOrderStatusSchema
>;

/**
 * Bounded-authority budget for a delegated specialist run (the "specialist
 * profile" delegation already carries owner tedi, capabilities, tools,
 * boundaries, authority, and output contract on the work order; this adds the
 * one missing piece — explicit caps). Native runs enforce maxToolCalls, deadlineMs and durable inference token
 * reservations. maxUsd fails closed before inference until authoritative cost
 * accounting is available. An omitted cap means "no explicit cap from the work
 * order" and the target tedi's own profile/policy budgets still apply.
 */
export const DelegationBudgetSchema = z.object({
	maxToolCalls: z.number().int().positive().optional(),
	maxTokens: z.number().int().positive().optional(),
	maxUsd: z.number().nonnegative().optional(),
	deadlineMs: z.number().int().positive().optional(),
});
export type DelegationBudget = z.infer<typeof DelegationBudgetSchema>;

/**
 * Machine-readable task authority carried from the Kernel's independently
 * applied entrustment through the delegated child's durable workflow. This is
 * an execution ceiling, not prompt guidance: the child runtime exposes only
 * the exact local tool keys and namespaced MCP callables listed here.
 */
export const DelegationAuthorityEnvelopeSchema = z.object({
	version: z.literal("earned-delegation.v1"),
	grantId: z.string().min(1),
	grantRevision: z.number().int().positive(),
	decisionId: z.string().min(1),
	activityId: z.string().min(1),
	activityVersion: z.number().int().positive(),
	taskFamily: z.string().min(1),
	riskLevel: z.enum(["low", "medium", "high", "critical"]),
	environment: z.string().min(1),
	allowedToolIds: z.array(z.string().min(1)).max(64),
	expiresAt: z.string().nullable(),
});
export type DelegationAuthorityEnvelope = z.infer<
	typeof DelegationAuthorityEnvelopeSchema
>;

export const DelegationContractSchema = z.object({
	successCriteria: z.array(z.string()),
	budgetHint: z.string(),
	deadlineHint: z.string(),
	failurePolicy: z.string(),
});
export type DelegationContract = z.infer<typeof DelegationContractSchema>;

/** Operator-supplied verify command carried by a delegation (bounded). */
export const DelegationVerifyCommandSchema = z.string().trim().min(1).max(500);

/** Request-derived ceiling intersected with the executor's existing authority. */
export const DelegationCapabilityPlanSchema = z.object({
	version: z.literal("delegation-capabilities.v1"),
	requiredCapabilities: z.array(z.string().min(1)).max(64),
	allowedToolIds: z.array(z.string().min(1)).max(64),
	missingCapabilities: z.array(z.string().min(1)).max(64),
	urls: z.array(z.url()).max(64),
	outputIds: z.array(z.uuid()).max(64),
	stewardCloseoutTargets: StewardCloseoutTargetsSchema.optional(),
});
export type DelegationCapabilityPlan = z.infer<
	typeof DelegationCapabilityPlanSchema
>;

export const DelegationWorkOrderSchema = z.object({
	autonomyClass: z.string().optional(),
	autonomyPolicyPack: z
		.object({ id: z.string(), version: z.number().int().positive() })
		.optional(),
	id: z.string().optional(),
	approvalRequestId: z.string().optional(),
	kind: z
		.enum(["tedi.delegate", "workstation.attach"])
		.default("tedi.delegate"),
	status: DelegationWorkOrderStatusSchema.default("draft"),
	targetTediId: z.string(),
	targetTediLabel: z.string().optional(),
	objective: z.string(),
	outputContract: z.string(),
	toolGuidance: z.array(z.string()).default([]),
	capabilityPlan: DelegationCapabilityPlanSchema.optional(),
	boundaries: z.array(z.string()).default([]),
	executionRequirement: ExecutionRequirementSchema,
	contract: DelegationContractSchema,
	traceExcerpts: z.array(z.string()).default([]),
	projectValidation: z.boolean().default(false),
	outputSchema: z.record(z.string(), z.unknown()).nullable(),
	// Specialist bounded-authority caps; see DelegationBudgetSchema.
	budget: DelegationBudgetSchema.optional(),
	/**
	 * The entrustment grant Home matched at dispatch. When present the child
	 * runtime evaluates every tool call against it (shadow records, enforce
	 * denies). Absent means the dispatch was authorized by the decision itself
	 * (operator, approval, or autonomous dispatch); the child then runs on the
	 * supervised ceiling with no per-tool authority evaluation.
	 */
	authorityEnvelope: DelegationAuthorityEnvelopeSchema.optional(),
	authorityMode: z.enum(["shadow", "enforce"]).default("shadow"),
	sourceContent: z.string(),
	requestPreview: z.string().optional(),
	resultContract: RuntimeMetadataSchema.optional(),
	/**
	 * An exact command the child must run in its own environment before it
	 * reports, quoting the final output under a `Verification output:` heading.
	 * Home downgrades a success report that lacks that section to partial.
	 */
	verifyCommand: DelegationVerifyCommandSchema.optional().describe(
		"Absent when the operator did not pass --verify; only an explicit delegation carries a verify command.",
	),
});
export type DelegationWorkOrder = z.infer<typeof DelegationWorkOrderSchema>;

export const ListPendingHomeDelegationsInputSchema = z
	.object({
		organizationId: z.string().optional(),
		limit: z.number().int().positive().max(50).optional(),
		workspaceId: z
			.uuid()
			.optional()
			.describe("Only holds from conversations in this workspace"),
	})
	.strict();
export type ListPendingHomeDelegationsInput = z.infer<
	typeof ListPendingHomeDelegationsInputSchema
>;

export const ResolveHomeDelegationWorkOrderInputSchema = z.object({
	organizationId: z.string().optional(),
	approvalRequestId: z.string().min(1),
	status: z.enum(["approved", "rejected"]),
	resolution: z.string().max(2000).optional(),
});
export type ResolveHomeDelegationWorkOrderInput = z.infer<
	typeof ResolveHomeDelegationWorkOrderInputSchema
>;

export const RetryDelegationWorkItemInputSchema = z.object({
	organizationId: z.string().optional(),
	workItemId: z.string().min(1),
});
export type RetryDelegationWorkItemInput = z.infer<
	typeof RetryDelegationWorkItemInputSchema
>;

export const SweepDelegationAutonomyInputSchema = z.object({
	organizationId: z.string().optional(),
	limit: z.number().int().min(1).max(20).default(1),
	cursor: z.object({ at: z.string(), id: z.string() }).optional(),
	excludeReferences: z
		.array(z.string().min(8).max(200))
		.max(20)
		.default([])
		.describe("Literal resource or run references that must remain held."),
});
export const SweepDelegationAutonomyResultSchema = z.object({
	sweepId: z.string().uuid(),
	dispatched: z.array(z.string()),
	blocked: z.array(z.object({ runId: z.string(), reason: z.string() })),
	held: z.array(z.object({ runId: z.string(), reason: z.string() })),
	nextCursor: z.object({ at: z.string(), id: z.string() }).nullable(),
});
