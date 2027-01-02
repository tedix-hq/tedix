import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Tedi Approvals Contract
 * oRPC contract for the human-in-the-loop approval queue
 *
 * Used by: Tedix OS Activity, tedi Workers (via service binding)
 */

import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	JsonValueSchema,
	PaginationMetaSchema,
	PaginationSchema,
} from "../schemas/common";

import {
	BrowserLoginSessionSchema,
	BrowserTakeoverStatusSchema,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import { ApprovalEditsInputSchema } from "../schemas/approval-edits";
import { ApprovalRequestIdSchema } from "../schemas/approval-request-id";

// =============================================================================
// SCHEMAS
// =============================================================================

export const ApprovalReviewEvidenceRefSchema = z.object({
	kind: z.enum([
		"approval_request",
		"conversation",
		"home_run",
		"runtime_run",
		"tedi",
		"delegate_tedi",
		"tool_call",
		"trace_bundle",
		"workflow",
		"browser_session",
		"work_item",
	]),
	id: z.string(),
});

export const BrowserTakeoverInteractionSchema = z.object({
	type: z.literal("browser_takeover"),
	reason: z.enum(["login", "mfa", "captcha", "consent", "operator_takeover"]),
	sessionId: z.string(),
	mode: z.literal("tab"),
	targets: z.array(
		z.object({
			targetId: z.string(),
			url: z.url(),
			pageUrl: z.url().nullable(),
			title: z.string().nullable(),
		}),
	),
	urlExpiresAt: z.string(),
});

export const ApprovalReviewSchema = z.object({
	intent: z.enum([
		"tool_write",
		"workstation_attach",
		"runtime_permission",
		"browser_takeover",
		"unknown",
	]),
	state: z.enum(["requires_decision", "resolved", "closed"]),
	decisionMode: z.enum(["approve_or_reject", "no_action"]),
	outcome: z.enum(["approved", "rejected", "cancelled", "expired"]).nullable(),
	safetyDefault: z.literal("deny_on_timeout"),
	summary: z.string(),
	operatorQuestion: z.string(),
	timeout: z.object({
		expired: z.boolean(),
		terminalStatus: z.enum(["expired"]).nullable(),
		defaultDecision: z.enum(["deny"]).nullable(),
		reason: z.string(),
	}),
	evidenceRefs: z.array(ApprovalReviewEvidenceRefSchema),
	interaction: BrowserTakeoverInteractionSchema.nullable(),
});

export const ApprovalDecidedBySchema = z.object({
	by: z.enum(["person", "agent", "api_key", "rule", "policy"]),
	/** The person or agent; for a rule, whoever applied it to waiting requests. */
	name: z.string().nullable(),
	/** The owner a delegate decided for. */
	forName: z.string().optional(),
	/** Absent when the saved rule has since been deleted. */
	rule: z
		.object({
			actionType: z.string(),
			toolSlug: z.string().nullable(),
			verb: z.string().nullable(),
			createdByName: z.string().nullable(),
		})
		.optional(),
	/** Why platform policy decided without a person. */
	reason: z.string().optional(),
});

export type ApprovalDecidedBy = z.infer<typeof ApprovalDecidedBySchema>;

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const ApprovalRequestSchema = z.object({
	id: z.string(),
	tediId: z.string(),
	orgId: z.string(),
	actionType: z.string(),
	description: z.string(),
	payload: z.record(z.string(), JsonValueSchema),
	status: z.enum(["pending", "approved", "rejected", "cancelled", "expired"]),
	createdAt: z.string(),
	expiresAt: z.string(),
	resolvedAt: z.string().nullable(),
	resolvedBy: z.string().nullable(),
	resolution: z.string().nullable(),
	workflowId: z.string().nullable(),
	review: ApprovalReviewSchema,
	approvalBlocker: z.string().optional(),
	/** Who or what decided it. Only History reads (`history`) carry it. */
	decision: ApprovalDecidedBySchema.optional(),
	/** The caller asked for this and may still take it back. */
	canWithdraw: z.literal(true).optional(),
	/** Returned by getById for a human who can approve this exact provider call. */
	providerReviewHash: Sha256Schema.optional(),
});

export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

const ApprovalProvenanceCursorSchema = z.strictObject({
	timestamp: z.string().min(1).max(64),
	id: z.string().min(1).max(200),
});
const ApprovalProvenancePageInputSchema = z.strictObject({
	limit: z.number().int().min(1).max(25).default(10),
	cursor: ApprovalProvenanceCursorSchema.optional(),
});

const ApprovalExecutionReceiptBaseSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	approvalRequestId: z.string(),
	idempotencyKey: z.string(),
	canonicalInputHash: z.string(),
	recordHash: z.string(),
	evidenceKind: z.literal("execution_receipt"),
	baselineFenceOutcome: z.enum(["matched", "stale", "not_checked"]),
	providerReceiptRefs: z.array(
		z.object({ provider: z.string(), ref: z.string() }),
	),
	executedAt: z.string(),
	createdAt: z.string(),
});
export const ApprovalExecutionReceiptRecordSchema = z.discriminatedUnion(
	"outcome",
	[
		ApprovalExecutionReceiptBaseSchema.extend({
			outcome: z.literal("succeeded"),
			observedResult: z.record(z.string(), JsonValueSchema),
			observedError: z.null(),
		}),
		ApprovalExecutionReceiptBaseSchema.extend({
			outcome: z.literal("failed"),
			observedResult: z.null(),
			observedError: z.object({
				code: z.string(),
				message: z.string(),
				retryable: z.boolean().optional(),
			}),
		}),
	],
);

export const ApprovalProvenanceSchema = z.object({
	approvalRequestId: z.string(),
	executionReceipts: z.object({
		records: z.array(ApprovalExecutionReceiptRecordSchema).max(25),
		nextCursor: ApprovalProvenanceCursorSchema.nullable(),
	}),
});
export type ApprovalProvenance = z.infer<typeof ApprovalProvenanceSchema>;

export const ApprovalReviewManifestActionSchema = z.object({
	order: z.number().int().nonnegative(),
	inclusion: z.literal("requested"),
	canonicalInputHash: Sha256Schema,
	approval: ApprovalRequestSchema,
	execution: z.object({
		state: z.enum(["none", "succeeded", "failed", "unknown"]),
		receiptId: z
			.string()
			.nullable()
			.describe(
				"Null when no execution receipt matches the exact executable input; approval alone does not prove execution.",
			),
	}),
});

export const ApprovalReviewManifestSchema = z.object({
	manifestHash: Sha256Schema,
	generatedAt: z.string(),
	actions: z.array(ApprovalReviewManifestActionSchema).max(25),
});
export type ApprovalReviewManifest = z.infer<
	typeof ApprovalReviewManifestSchema
>;

export const ApprovalReviewDecisionResultSchema = z.object({
	approvalRequestId: z.string().uuid(),
	outcome: z.enum(["approved", "vetoed", "failed", "unknown", "conflict"]),
	reason: z.string(),
});

export const ProvisionalOutcomeSchema = z.strictObject({
	id: z.uuid(),
	tediId: z.uuid(),
	orgId: z.uuid(),
	conversationId: z
		.string()
		.nullable()
		.describe(
			"Absent when the provisional outcome was not produced in a conversation.",
		),
	runId: z
		.string()
		.nullable()
		.describe(
			"Absent when the provisional outcome was not produced by a runtime run.",
		),
	kind: z.enum(["draft", "configuration_proposal"]),
	state: z.enum(["provisional", "promoted", "rolled_back"]),
	title: z.string(),
	payload: z.record(z.string(), JsonValueSchema),
	createdAt: z.string(),
	promotionApprovalRequestId: z
		.uuid()
		.nullable()
		.describe("Present only after promotion through canonical approval."),
	promotedAt: z
		.string()
		.nullable()
		.describe("Present only after the outcome has been promoted."),
	promotedBy: z
		.string()
		.nullable()
		.describe("Principal that recorded the approved promotion."),
	rolledBackAt: z
		.string()
		.nullable()
		.describe("Present only after a promoted outcome has been rolled back."),
	rolledBackBy: z
		.string()
		.nullable()
		.describe("Principal that recorded the rollback."),
	rollbackReason: z
		.string()
		.nullable()
		.describe("Operator-supplied reason for rollback, absent before rollback."),
});
export type ProvisionalOutcome = z.infer<typeof ProvisionalOutcomeSchema>;

// =============================================================================
// CONTRACT
// =============================================================================

export const tediApprovalsContract = oc
	.route({ tags: ["tedi-approvals"], prefix: "/tedi-approvals" })
	.errors(baseErrors)
	.router({
		/** Store a non-canonical outcome. This never creates or resolves approval. */
		createProvisionalOutcome: oc
			.route({
				method: "POST",
				path: "/provisional-outcomes",
				summary: "Record a provisional outcome",
				tags: ["tedi-approvals"],
				successStatus: 201,
				mcp: { audience: "platform" },
			})
			.input(
				z.strictObject({
					tediId: z.uuid(),
					orgId: z.uuid(),
					conversationId: z
						.string()
						.min(1)
						.optional()
						.describe(
							"Optional for provisional outcomes created outside a conversation.",
						),
					runId: z
						.string()
						.min(1)
						.optional()
						.describe(
							"Optional for provisional outcomes created outside a runtime run.",
						),
					kind: z.enum(["draft", "configuration_proposal"]),
					title: z.string().min(1).max(200),
					payload: z.record(z.string(), JsonValueSchema),
				}),
			)
			.output(ProvisionalOutcomeSchema),

		/** List non-canonical outcomes for the caller's organization. */
		listProvisionalOutcomes: oc
			.route({
				method: "GET",
				path: "/provisional-outcomes",
				summary: "List provisional outcomes",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				z.strictObject({
					tediId: z
						.uuid()
						.optional()
						.describe(
							"Optional filter; omission lists outcomes for every tedi in the caller organization.",
						),
					limit: z.coerce.number().int().min(1).max(100).default(50),
				}),
			)
			.output(z.object({ data: z.array(ProvisionalOutcomeSchema) })),

		/** Create the exact typed approval that may promote this inert record. */
		requestProvisionalOutcomePromotion: oc
			.route({
				method: "POST",
				path: "/provisional-outcomes/{id}/request-promotion",
				summary: "Request promotion of a provisional outcome",
				tags: ["tedi-approvals"],
				successStatus: 201,
				mcp: { audience: "platform" },
			})
			.input(
				z.strictObject({
					id: z.uuid(),
					tediId: z.uuid(),
					orgId: z.uuid(),
					ttlHours: z.number().min(1).max(168).default(24),
				}),
			)
			.output(ApprovalRequestSchema),

		promoteProvisionalOutcome: oc
			.route({
				method: "POST",
				path: "/provisional-outcomes/{id}/promote",
				summary: "Promote an approved provisional outcome",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(z.strictObject({ id: z.uuid(), approvalRequestId: z.uuid() }))
			.output(ProvisionalOutcomeSchema),

		rollbackProvisionalOutcome: oc
			.route({
				method: "POST",
				path: "/provisional-outcomes/{id}/rollback",
				summary: "Roll back a promoted provisional outcome",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				z.strictObject({ id: z.uuid(), reason: z.string().min(1).max(2000) }),
			)
			.output(ProvisionalOutcomeSchema),

		/**
		 * Create an approval request (internal — called by tedi via service binding)
		 * POST /tedi-approvals
		 */
		create: oc
			.route({
				method: "POST",
				path: "" as `/${string}`,
				summary: "Create approval request",
				description:
					"Create a new pending approval request. Called by tedis when governance policy requires human approval.",
				tags: ["tedi-approvals"],
				successStatus: 201,
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					tediId: z.uuid(),
					orgId: z.uuid(),
					actionType: z.string().min(1),
					description: z.string().min(1).max(2000),
					payload: z.record(z.string(), z.unknown()),
					replacesApprovalRequestId: z.uuid().optional(),
					ttlHours: z.number().min(1).max(168).default(24),
				}),
			)
			.output(ApprovalRequestSchema),

		/**
		 * List approval requests (user auth — Tedix OS Activity)
		 * GET /tedi-approvals
		 */
		list: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,
				summary: "List approval requests",
				description:
					"See what is waiting for approval: list approval requests for the current organization with optional filters. Held Home delegations are not listed here: the parent Home run is the approval (id `home-delegation:<runId>`). Read them with `kernelRuntime.listPendingHomeDelegations` and answer with `kernelRuntime.respondApproval`.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				z
					.object({
						id: z.uuid().optional(),
						tediId: z.uuid().optional(),
						status: z
							.enum(["pending", "approved", "rejected", "cancelled", "expired"])
							.optional(),
						actionType: z.string().optional(),
						clearableExpiredOnly: z.boolean().optional(),
						executionAttentionOnly: z.boolean().optional(),
						history: z
							.enum(["all", "decisions", "automatic"])
							.optional()
							.describe(
								"Only answered, expired and withdrawn requests, each with who decided it. `decisions` leaves out automatic approvals; `automatic` lists only those",
							),
						search: z
							.string()
							.max(200)
							.optional()
							.describe(
								"Words that must all appear in the request: its description, app, tool or inputs such as recipient and subject",
							),
						decidableOnly: z
							.boolean()
							.optional()
							.describe(
								"Only requests the caller can decide in their accessible personal or shared context",
							),
						workspaceId: z
							.uuid()
							.optional()
							.describe(
								"Only requests made in this workspace. A workspace the caller cannot open lists nothing",
							),
					})
					.extend(PaginationSchema.shape)
					.strict()
					.optional(),
			)
			.output(
				z.object({
					data: z.array(ApprovalRequestSchema),
					pagination: PaginationMetaSchema,
				}),
			),

		/**
		 * Get a single approval request by ID (user or tedi auth)
		 * GET /tedi-approvals/{id}
		 */
		getById: oc
			.route({
				method: "GET",
				path: "/{id}",
				summary: "Get approval request",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(z.object({ id: ApprovalRequestIdSchema }))
			.output(ApprovalRequestSchema),

		getProvenance: oc
			.route({
				method: "GET",
				path: "/{approvalRequestId}/provenance",
				summary: "Inspect immutable observed execution receipts",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				z.strictObject({
					approvalRequestId: z.uuid(),
					executionReceipts: ApprovalProvenancePageInputSchema.default({
						limit: 10,
					}),
				}),
			)
			.output(ApprovalProvenanceSchema),

		getReviewManifest: oc
			.route({
				method: "POST",
				path: "/review-manifest",
				summary: "Build an ordered approval review manifest",
				description:
					"Builds a server-derived, immutable review snapshot for up to 25 existing approval requests. This grants no authority.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				z.strictObject({
					approvalRequestIds: z.array(z.string().uuid()).min(1).max(25),
				}),
			)
			.output(ApprovalReviewManifestSchema),

		resolveReviewManifest: oc
			.route({
				method: "POST",
				path: "/review-manifest/resolve",
				summary: "Resolve explicit decisions from an approval review manifest",
				description:
					"Applies only the explicit per-action approve or veto decisions bound to the exact server-expanded manifest and action hashes. Vetoes settle before any approval executes.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				z.strictObject({
					approvalRequestIds: z.array(z.string().uuid()).min(1).max(25),
					expectedManifestHash: Sha256Schema,
					decisions: z
						.array(
							z.strictObject({
								approvalRequestId: z.string().uuid(),
								expectedCanonicalInputHash: Sha256Schema,
								decision: z.enum(["approve", "approve_for_grant", "veto"]),
								resolution: z
									.string()
									.max(2000)
									.optional()
									.describe(
										"Optional operator rationale; omission records the explicit decision without a free-text explanation.",
									),
							}),
						)
						.min(1)
						.max(25),
				}),
			)
			.output(
				z.object({
					manifest: ApprovalReviewManifestSchema,
					results: z.array(ApprovalReviewDecisionResultSchema),
				}),
			),

		getBrowserTakeoverStatus: oc
			.route({
				method: "POST",
				path: "/{id}/browser-takeover-status",
				summary: "Refresh browser takeover Live View",
				mcp: { audience: "platform" },
			})
			.input(z.object({ id: z.uuid() }))
			.output(BrowserTakeoverStatusSchema),

		getBrowserLoginSession: oc
			.route({
				method: "GET",
				path: "/browser-login-sessions/{tediId}",
				summary: "Read a tedi's browser sign-in",
				description:
					"The sign-in a person left in this tedi's browser through an approved Live View takeover: who approved it, which sites, and when it expires. Null when there is none.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(z.object({ tediId: z.uuid() }))
			.output(z.object({ login: BrowserLoginSessionSchema.nullable() })),

		endBrowserLoginSession: oc
			.route({
				method: "POST",
				path: "/browser-login-sessions/{tediId}/end",
				summary: "End a tedi's browser sign-in",
				description:
					"Close the tedi's Browser Run session, discarding its cookies and sign-in. The tedi must ask for a new takeover to sign in again. Audited.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(z.object({ tediId: z.uuid() }))
			.output(z.object({ ended: BrowserLoginSessionSchema.nullable() })),

		/**
		 * Resolve an approval request (approve or reject)
		 * POST /tedi-approvals/{id}/resolve
		 */
		resolve: oc
			.route({
				method: "POST",
				path: "/{id}/resolve",
				summary: "Resolve approval request",
				description:
					"Approve or reject a pending approval request. Only pending requests can be resolved. An approver may change declared editable fields when approving; the change is validated against the tool schema and audited.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				z.object({
					id: ApprovalRequestIdSchema,
					status: z.enum(["approved", "rejected"]),
					resolution: z.string().max(2000).optional(),
					delegateRecommendation: z.boolean().optional(),
					expectedCanonicalInputHash: Sha256Schema.optional().describe(
						"Resolve an MCP tool call only if its input still matches the reviewed request. Cannot be combined with edits or delegation.",
					),
					edits: ApprovalEditsInputSchema.optional().describe(
						"Approve with changes: new values for fields the request declares editable. Only valid with status approved; omission approves the action exactly as proposed.",
					),
				}),
			)
			.output(ApprovalRequestSchema),

		/**
		 * Run an approved gateway call once more after a platform-side failure
		 * POST /tedi-approvals/{id}/retry-execution
		 */
		retryExecution: oc
			.route({
				method: "POST",
				path: "/{id}/retry-execution",
				summary: "Try an approved call again",
				description:
					"Runs an approved gateway call (an owner's tool call parked for approval) again after its last run failed on the platform's side, such as a tool lookup or transport error, or was cut off before it reached the target. Only an owner or admin may retry, only while the request is still approved, unconsumed and within its window. A call the target refused, a target that changed, or a run that already happened is not retried. The result is recorded on the request.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(z.object({ id: z.uuid() }))
			.output(ApprovalRequestSchema),

		/**
		 * Clear an approved call's failed or cut-off run from the waiting list
		 * POST /tedi-approvals/{id}/dismiss-execution
		 */
		dismissExecution: oc
			.route({
				method: "POST",
				path: "/{id}/dismiss-execution",
				summary: "Dismiss an approved call that did not finish",
				description:
					"Takes an approved gateway call off the waiting list after its last run failed or was cut off. Only an owner or admin may dismiss, and only a run nothing is working on: a queued or running call keeps going. A dismissed call is never run again, by a person or automatically. The dismissal and who made it are recorded on the request and in the audit log.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(z.object({ id: z.uuid() }))
			.output(ApprovalRequestSchema),

		/**
		 * Close every request in the caller's organization whose window has passed
		 * POST /tedi-approvals/clear-expired
		 */
		clearExpired: oc
			.route({
				method: "POST",
				path: "/clear-expired",
				summary: "Clear expired approval requests",
				description:
					"Marks pending approval requests in the caller's organization whose expiry has passed as expired. An expired request was never approved, so nothing runs; this only removes it from the waiting list. Requests still inside their window are untouched.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(z.strictObject({}).optional())
			.output(z.object({ cleared: z.number().int().nonnegative() })),

		/**
		 * Withdraw a pending approval request; only its requester can
		 * POST /tedi-approvals/{id}/cancel
		 */
		cancel: oc
			.route({
				method: "POST",
				path: "/{id}/cancel",
				summary: "Withdraw your own approval request",
				description:
					"Withdraw a pending approval request that is no longer needed. Only the person or agent that asked for it can; everyone else declines it instead. Nothing runs, and a withdrawn request cannot be approved later. The requests of a finished or cancelled task, a stopped run and an archived chat are withdrawn by themselves.",
				mcp: { scope: "mcp:work.write" },
			})
			.input(
				z.object({
					id: ApprovalRequestIdSchema,
					reason: z.string().max(2000).optional(),
				}),
			)
			.output(ApprovalRequestSchema),
	});
