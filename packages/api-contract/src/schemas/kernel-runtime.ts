import * as z from "zod";
import { TediMessageAttachmentSchema } from "./cognitive-runtime";
import {
	TediRuntimeBackendSchema,
	TediRuntimeEventKindSchema,
} from "./cognitive-runtime-enums";
import { JsonValueSchema } from "./common";
import { DelegationVerifyCommandSchema } from "./kernel-delegation";
import { HomeMessageSchema } from "./kernel-conversations";
import { HomeRunSchema } from "./kernel-runs";
import { KernelAcceptanceCheckSchema } from "./kernel-request";
import { ModelRefSchema } from "./model-catalog";
import { StewardCloseoutTargetsSchema } from "./steward-closeout";

const RuntimeMetadataSchema = z.record(z.string(), z.unknown());

export const HomeAttentionRouteSchema = z.object({
	id: z.string(),
	ownerTediId: z.string().nullable().optional(),
	ownerLabel: z.string(),
	routeKind: z.enum(["home", "agent", "workstation", "workflow", "human"]),
	confidence: z.number().min(0).max(1),
	risk: z.enum(["low", "medium", "high"]).default("low"),
	novelty: z.enum(["known", "mixed", "new"]).default("known"),
	rationale: z.string(),
	policy: z.string(),
	outcome: z
		.enum(["proposed", "approved", "dispatched", "completed", "rejected"])
		.default("proposed"),
});
export type HomeAttentionRoute = z.infer<typeof HomeAttentionRouteSchema>;

export const HomePlanAssignmentSchema = z.object({
	id: z.string(),
	ownerTediId: z.string(),
	ownerSlug: z.string().nullable().optional(),
	ownerLabel: z.string(),
	routeKind: z.enum(["agent", "workstation", "workflow", "human"]),
	objective: z.string(),
	expectedEvidence: z.array(z.string()).default([]),
	risk: z.enum(["low", "medium", "high"]).default("low"),
	confidence: z.number().min(0).max(1),
	requiresApproval: z.boolean().default(true),
	/**
	 * Required branches determine whether the plan can succeed. Optional branches
	 * are still awaited, traced, and synthesized, but a terminal failure/cancel on
	 * an optional branch does not fail an otherwise successful plan.
	 */
	required: z.boolean(),
	status: z
		.enum([
			"proposed",
			"approved",
			"queued",
			"running",
			"completed",
			"failed",
			"canceled",
		])
		.default("proposed"),
	workItemId: z.string().nullable().optional(),
	childRunId: z.string().nullable().optional(),
	childConversationId: z.string().nullable().optional(),
	approvedAt: z.string().nullable().optional(),
	dispatchedAt: z.string().nullable().optional(),
	error: z.string().nullable().optional(),
});
export type HomePlanAssignment = z.infer<typeof HomePlanAssignmentSchema>;

export const HomePlanSchema = z.object({
	id: z.string(),
	status: z
		.enum([
			"proposed",
			"approved",
			"dispatching",
			"completed",
			"failed",
			"canceled",
		])
		.default("proposed"),
	summary: z.string(),
	source: z.string().default("kernelRuntime.plan.v0"),
	createdAt: z.string(),
	/** Objective inherited by every approved assignment Work Item, when present. */
	objectiveId: z.string().nullable().optional(),
	assignments: z.array(HomePlanAssignmentSchema),
	attentionRoutes: z.array(HomeAttentionRouteSchema).default([]),
	// Inferred cross-owner dependency edges, computed at PROPOSE time (before any
	// Work Item exists) so they are keyed by ownerTediId, not workItemId — each
	// owner maps 1:1 to one assignment (HomePlanAssignmentSchema.ownerTediId).
	// Direction is BLOCKER → DEPENDENT: `fromOwnerTediId` finishes first and
	// `toOwnerTediId` waits on it. At approval time this maps directly (no flip)
	// to a work_item_relations row {relationType:"blocks", fromWorkItemId=from,
	// toWorkItemId=to}, which queryWorkItemBlockers reads as "from blocks to".
	dependencies: z.array(
		z.object({
			fromOwnerTediId: z.string(),
			toOwnerTediId: z.string(),
			reason: z.string(),
		}),
	),
});
export type HomePlan = z.infer<typeof HomePlanSchema>;

export const KernelRuntimeEventSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	kind: TediRuntimeEventKindSchema,
	conversationId: z.string(),
	runId: z.string().optional(),
	messageId: z.string().optional(),
	causeEventId: z
		.string()
		.min(1)
		.nullable()
		.optional()
		.describe(
			"Absent or null for legacy events and events without an explicitly recorded cause; never inferred during replay.",
		),
	delegatedTediId: z.string().nullable().optional(),
	childRunId: z.string().nullable().optional(),
	sequence: z.number().int().nonnegative().optional(),
	delta: z.string().optional(),
	payload: RuntimeMetadataSchema.optional(),
	runtime: z
		.object({
			backend: TediRuntimeBackendSchema,
			externalId: z.string().optional(),
			externalUrl: z.string().optional(),
			metadata: RuntimeMetadataSchema.optional(),
		})
		.optional(),
	createdAt: z.string(),
});
export type KernelRuntimeEvent = z.infer<typeof KernelRuntimeEventSchema>;

export const ApproveHomePlanAssignmentsInputSchema = z.object({
	organizationId: z.string().optional(),
	runId: z.string().min(1),
	assignmentIds: z.array(z.string().min(1)).optional(),
	dispatch: z.boolean().default(true),
	approvalNote: z.string().max(2000).optional(),
});
export type ApproveHomePlanAssignmentsInput = z.infer<
	typeof ApproveHomePlanAssignmentsInputSchema
>;

export const HomePlanAssignmentApprovalResultSchema = z.object({
	assignmentId: z.string(),
	ownerTediId: z.string(),
	status: HomePlanAssignmentSchema.shape.status,
	workItemId: z.string(),
	childRunId: z.string().nullable().optional(),
	childConversationId: z.string().nullable().optional(),
	error: z.string().nullable().optional(),
});
export type HomePlanAssignmentApprovalResult = z.infer<
	typeof HomePlanAssignmentApprovalResultSchema
>;

export const KernelExecutionPolicySchema = z.enum(["normal", "observe_only"]);
export type KernelExecutionPolicy = z.infer<typeof KernelExecutionPolicySchema>;

export const EnqueueHomeMessageInputSchema = z.object({
	organizationId: z.string().optional(),
	conversationId: z.string().optional(),
	// Empty content is valid for attachment-only sends (voice notes record ""
	// typed text); "content OR attachments" is enforced in the router handler.
	content: z.string(),
	idempotencyKey: z.string().min(1).optional(),
	delegateToTediId: z.string().optional(),
	requestAcceptanceChecks: z
		.array(KernelAcceptanceCheckSchema)
		.max(20)
		.optional(),
	executionPolicy: KernelExecutionPolicySchema.default("normal").describe(
		"Server-enforced authority ceiling. observe_only preserves the Kernel route decision but forbids attachments, delegation, approvals, writes, and workflow execution.",
	),
	/**
	 * Verify command for an explicit delegation: the child runs it before
	 * reporting and quotes its output; Home treats a success report without a
	 * `Verification output:` section as partial.
	 */
	verifyCommand: DelegationVerifyCommandSchema.optional().describe(
		"Omitted unless the operator passes --verify with an explicit delegation; ordinary Home turns carry none.",
	),
	/** A per-turn request. The server revalidates it against the caller's live catalog. */
	modelRef: ModelRefSchema.optional().describe(
		"Optional per-turn model request. Omission preserves the organization routing default; a supplied ref is admitted against the caller's live model catalog before Kernel use.",
	),
	attachments: z.array(TediMessageAttachmentSchema).optional(),
	/** Sent by the Start button on a workflow offer; never inferred from text. */
	startOfferedWorkflow: z
		.string()
		.trim()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"Slug of the workflow Home offered in its latest reply in this conversation. The server starts it only while that offer is still the latest reply and the caller may start workflows; otherwise the message is handled as an ordinary turn.",
		),
	metadata: z
		.object({
			stewardCloseoutTargets: StewardCloseoutTargetsSchema.optional(),
			workItemId: z
				.string()
				.trim()
				.min(1)
				.optional()
				.describe(
					"To continue existing Work through Home or an explicit delegation, pass its Work Item ID here. Prose references do not select Work. Existing admission, executor and approval checks still apply; this does not rebind a Computer lease.",
				),
			repositoryPublication: z
				.literal("git_push")
				.optional()
				.describe(
					"Declare this only when the delegated tedi itself must publish its commit with git push from its cloud computer. Where the cloud computer cannot publish, the delegation is refused before it starts and names the runner handoff. Omit it otherwise: the message text is never read for this.",
				),
		})
		.catchall(z.unknown())
		.optional(),
});
export type EnqueueHomeMessageInput = z.input<
	typeof EnqueueHomeMessageInputSchema
>;

export const EnqueueHomeMessageOutputSchema = z.object({
	idempotencyKey: z.string(),
	conversationId: z.string(),
	status: z.enum([
		"queued",
		"failed",
		"needs_delegation",
		"requires_approval",
		"completed",
	]),
	run: HomeRunSchema,
	homePlan: HomePlanSchema.optional(),
	assistantMessage: HomeMessageSchema.optional(),
	error: z.string().optional(),
});
export type EnqueueHomeMessageOutput = z.infer<
	typeof EnqueueHomeMessageOutputSchema
>;

/**
 * An explicit operator-issued, read-only MCP call. This is intentionally not
 * a Home message: Home remains a pure router, while the API verifies the live
 * tool catalog and persists a bounded transcript receipt for the caller.
 */
export const ExecuteHomeReadOnlyToolInputSchema = z.object({
	organizationId: z
		.string()
		.optional()
		.describe(
			"Optional only because the authenticated caller organization is authoritative when omitted.",
		),
	conversationId: z.string().min(1),
	appSlug: z.string().min(1).max(120),
	toolName: z.string().min(1).max(200),
	arguments: z.record(z.string(), JsonValueSchema).default({}),
	idempotencyKey: z.string().min(1).max(200),
});
export type ExecuteHomeReadOnlyToolInput = z.infer<
	typeof ExecuteHomeReadOnlyToolInputSchema
>;

export const ExecuteHomeReadOnlyToolOutputSchema = z.object({
	requestMessage: HomeMessageSchema,
	receiptMessage: HomeMessageSchema,
});
export type ExecuteHomeReadOnlyToolOutput = z.infer<
	typeof ExecuteHomeReadOnlyToolOutputSchema
>;

export const KernelToolResultReferenceSchema = z.strictObject({
	id: z.uuid(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	byteSize: z
		.number()
		.int()
		.nonnegative()
		.max(1024 * 1024),
	expiresAt: z.string(),
});

export const ReadKernelToolResultInputSchema = z.strictObject({
	organizationId: z
		.string()
		.optional()
		.describe(
			"Optional for client compatibility; the authenticated caller organization remains authoritative when omitted or supplied.",
		),
	conversationId: z.string().min(1),
	resultId: z.uuid(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	mode: z.enum(["page", "search"]).default("page"),
	offset: z.number().int().nonnegative().default(0),
	query: z
		.string()
		.min(1)
		.max(4_096)
		.optional()
		.describe("Required in search mode and unused in page mode."),
});

export const ReadKernelToolResultOutputSchema = z.strictObject({
	resultId: z.uuid(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	byteSize: z.number().int().nonnegative(),
	content: z.string(),
	matchOffset: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe(
			"Unicode code-point offset of a search match; null for page mode or no match.",
		),
	nextOffset: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe(
			"Unicode code-point offset for the next page; null at the end or when search has no match.",
		),
});

export const HomeReadOnlyToolSchema = z.object({
	name: z.string(),
	title: z.string(),
	description: z
		.string()
		.nullable()
		.describe("Null when the live tool declaration has no description."),
	inputSchema: JsonValueSchema,
	connectionState: z.enum(["connected", "connection_required", "unavailable"]),
	connectionReason: z
		.string()
		.nullable()
		.describe(
			"Operator-facing explanation of the current connection state; null when the tool is callable.",
		),
	connectProviderId: z
		.string()
		.nullable()
		.describe(
			"Descope outbound-app id for an operator connection handoff; null when no connection action can repair the state.",
		),
});

export const HomeReadOnlyAppSchema = z.object({
	slug: z.string(),
	name: z.string(),
	logoUrl: z
		.string()
		.nullable()
		.describe("Null when the organization app has no configured logo."),
	connectionState: z.enum(["connected", "connection_required", "unavailable"]),
	tools: z.array(HomeReadOnlyToolSchema),
});

export const ListHomeReadOnlyToolsInputSchema = z.strictObject({
	organizationId: z
		.string()
		.optional()
		.describe(
			"Omitted when the authenticated caller credential already supplies the authoritative organization.",
		),
});

export const ListHomeReadOnlyToolsOutputSchema = z.object({
	apps: z.array(HomeReadOnlyAppSchema),
});

export type HomeReadOnlyApp = z.infer<typeof HomeReadOnlyAppSchema>;
