import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isRetryableOwnerToolExecution } from "@tedix/api-contract/utils/owner-tool-execution";
import { extractTokenFromCookie } from "@tedix/auth/utils";
import { recordApprovalExecutionReceipt } from "@tedix/db/queries/approval-simulations";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	continueOwnerToolApprovalExecution,
	type OwnerToolApprovalExecution,
	recordOwnerToolApprovalExecution,
} from "@tedix/db/queries/owner-tool-approvals/execution";
import { addWorkItemComment } from "@tedix/db/queries/work-items/comments";
import { recordWorkDecisionContinuation } from "@tedix/db/queries/work-items/decision-continuation";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { canonicalDigest } from "../../../lib/blueprint-digest";
import { runtimeApprovalDelegate } from "../../../services/delegated-runtime-approval";
import type { BaseContext } from "../../orpc";
import { isProductSessionWithConnectionAccess } from "../../orpc-authorization";
import {
	executeWorkPlatformApproval,
	isWorkPlatformApproval,
} from "../work-items/platform-approval";
import {
	executeWorkGmailDraftApproval,
	isWorkGmailDraftApproval,
} from "../work-items/gmail-draft-approval";
import type { OwnerToolCallPayload } from "./owner-tool-approval-settlement";
import {
	isContinuableCall,
	nextOwnerToolContinuation,
	ownerToolContinuationSummary,
	ownerToolExecutionSummary,
	ownerToolReplayAppSlug,
	parseOwnerToolContinuation,
} from "./owner-tool-continuations";
import { errorMessage, nowIso } from "./runtime-shared";
import type {
	KernelWriteExecutorTimings,
	WriteExecutorEnv,
} from "./write-executor";
import {
	approvingUserId,
	executeApprovedOwnerToolCall,
} from "./write-executor-owner-tool";

let activeOwnerToolExecutor: typeof executeApprovedOwnerToolCall =
	executeApprovedOwnerToolCall;

export function setOwnerToolExecutorForTest(
	fn: typeof executeApprovedOwnerToolCall | null,
): void {
	activeOwnerToolExecutor = fn ?? executeApprovedOwnerToolCall;
}

/**
 * An approved call a Work asked for ended without running (or with an unknown
 * outcome). The approver sees it on the request; this tells the Work: a
 * comment people read on it, and a decision signal that wakes a waiting lane
 * to read the request's recorded result.
 */
export async function noticeOwnerToolCallNotRun(
	context: BaseContext,
	input: {
		organizationId: string;
		workItemId: string;
		approvalRequestId: string;
		toolId?: string;
		error: string;
	},
): Promise<void> {
	const at = nowIso();
	const call = input.toolId
		? `The approved call ${input.toolId.split("__").at(-1)}`
		: "An approved call";
	const body = `${call} did not run: ${input.error} (approval ${input.approvalRequestId})`;
	try {
		await addWorkItemComment(context.db, {
			id: crypto.randomUUID(),
			workItemId: input.workItemId,
			orgId: input.organizationId,
			authorType: "system",
			authorId: "approvals",
			body,
			metadata: {
				approvalRequestId: input.approvalRequestId,
				ownerToolCall: "not_run",
			},
			createdAt: at,
		});
		await recordWorkDecisionContinuation(context.db, {
			orgId: input.organizationId,
			workItemId: input.workItemId,
			kind: "approval",
			requestId: input.approvalRequestId,
			responseId: input.approvalRequestId,
			at,
			body,
		});
	} catch (error) {
		console.warn("[approvals] Work not-run notice failed", {
			approvalRequestId: input.approvalRequestId,
			error: errorMessage(error),
		});
	}
}

async function activeOwnerOrAdmin(
	context: BaseContext,
	organizationId: string,
	userId: string,
): Promise<boolean> {
	const member = await getMemberByUserId(context.db, organizationId, userId);
	return (
		member?.status === "active" && ["owner", "admin"].includes(member.role)
	);
}

export type OwnerToolRunOutcome = "succeeded" | "failed" | "queued";

/** Connection replay needs the executing human's verified grant, never an agent grant. */
export function hasVerifiedRequesterGrant(
	context: BaseContext,
	payload: OwnerToolCallPayload,
	actingUserId: string,
	organizationId: string,
): boolean {
	return (
		payload.target.transport === "mcp" &&
		context.authType === "user" &&
		context.user?.sub === actingUserId &&
		!context.tediId &&
		!context.externalAgentPrincipalId &&
		!context.ownerHostSessionId &&
		!context.browserAgentSeat &&
		((Array.isArray(context.user.scopes) &&
			context.user.scopes.includes("connections.execute")) ||
			// Product sessions carry tenant permissions, not OAuth scopes. Only
			// the human's exact approval may delegate their live connection access,
			// for an agent's call or one raised under their own login; an OAuth
			// client remains bounded by its own consented scopes.
			isProductSessionWithConnectionAccess(context, organizationId))
	);
}

/**
 * One claimed run of the stored call: apply-time access checks, the gateway
 * replay, and the record on the request, the receipt and the audit event.
 */
export async function runOwnerToolCall(
	context: BaseContext,
	input: {
		approval: TediApprovalRequest;
		payload: OwnerToolCallPayload;
		startedAt: string;
		retry?: { retriedBy: string; attempt: number };
	},
): Promise<OwnerToolRunOutcome> {
	const { approval, payload, startedAt } = input;
	const organizationId = approval.orgId;
	const attempt: Pick<OwnerToolApprovalExecution, "attempt" | "retriedBy"> =
		input.retry
			? { attempt: input.retry.attempt, retriedBy: input.retry.retriedBy }
			: {};

	const continuable = isContinuableCall(payload);
	const priorContinuation = parseOwnerToolContinuation(
		(approval.payload as Record<string, unknown>).continuation,
	);
	const finish = async (
		execution: Omit<
			OwnerToolApprovalExecution,
			"startedAt" | "attempt" | "retriedBy"
		>,
		observed:
			| { outcome: "succeeded"; data: unknown; cmsDraftPreviewSite?: string }
			| {
					outcome: "failed";
					error: string;
					credentialFailureBeforeDispatch?: boolean;
			  },
	): Promise<OwnerToolRunOutcome> => {
		const finishedAt = nowIso();
		let record: OwnerToolApprovalExecution = {
			...execution,
			...attempt,
			startedAt,
			finishedAt,
		};
		const progress = continuable
			? nextOwnerToolContinuation({
					args: payload.args,
					prior: priorContinuation,
					data: observed.outcome === "succeeded" ? observed.data : null,
					approvalExpiresAt: approval.expiresAt,
					now: Date.parse(finishedAt),
				})
			: null;
		let continued = false;
		if (progress && observed.outcome === "succeeded") {
			const note =
				progress.step.kind === "continue" ? "continuing" : progress.step.reason;
			record = {
				...record,
				summary: ownerToolContinuationSummary(progress.state, note),
			};
			if (progress.step.kind === "continue") {
				const queued: OwnerToolApprovalExecution = {
					status: "queued",
					startedAt,
					nextAttemptAt: finishedAt,
					summary: record.summary,
				};
				continued = await continueOwnerToolApprovalExecution(context.db, {
					id: approval.id,
					organizationId,
					startedAt,
					now: finishedAt,
					args: progress.step.args,
					execution: queued,
					continuation: { ...progress.state },
				});
				if (continued) record = queued;
				else
					record = {
						...record,
						summary: ownerToolContinuationSummary(
							progress.state,
							"stopped: the next run could not be queued",
						),
					};
			}
		}
		if (!continued) {
			const recorded = await recordOwnerToolApprovalExecution(context.db, {
				id: approval.id,
				organizationId,
				execution: record,
				credentialFailureBeforeDispatch:
					observed.outcome === "failed" &&
					observed.credentialFailureBeforeDispatch === true,
			});
			if (!recorded)
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Approval execution outcome could not be recorded",
				});
			record = recorded;
		}
		const runNumber = (priorContinuation?.runs ?? 0) + 1;
		const canonicalInputHash = `sha256:${await canonicalDigest({
			appSlug: payload.appSlug,
			toolId: payload.toolId,
			args: payload.args,
		})}`;
		const receiptFields = {
			approvalRequestId: approval.id,
			canonicalInputHash,
			baselineFenceOutcome: "not_checked" as const,
			...(observed.outcome === "succeeded"
				? {
						outcome: "succeeded" as const,
						observedResult: toJsonRecord({
							summary: record.summary ?? null,
							result: observed.data ?? null,
							...(observed.cmsDraftPreviewSite && {
								cmsDraftPreviewSite: observed.cmsDraftPreviewSite,
							}),
						}),
					}
				: {
						outcome: "failed" as const,
						observedError: {
							code: "owner_tool_call_failed",
							message: observed.error.slice(0, 500),
							retryable: isRetryableOwnerToolExecution(record),
						},
					}),
			providerReceiptRefs: [],
			executedAt: finishedAt,
		};
		try {
			await recordApprovalExecutionReceipt(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				idempotencyKey:
					runNumber > 1
						? `owner-tool-call:${approval.id}:run-${runNumber}`
						: `owner-tool-call:${approval.id}${input.retry ? ":retry" : ""}`,
				recordHash: `sha256:${await canonicalDigest(receiptFields)}`,
				createdAt: finishedAt,
				...receiptFields,
			});
		} catch (error) {
			console.warn("[approvals] owner tool call receipt failed", {
				approvalRequestId: approval.id,
				error: errorMessage(error),
			});
		}
		if (observed.outcome === "failed" && !continued && payload.workItemId)
			await noticeOwnerToolCallNotRun(context, {
				organizationId,
				workItemId: payload.workItemId,
				approvalRequestId: approval.id,
				toolId: payload.toolId,
				error: record.error ?? observed.error,
			});
		if (observed.outcome === "succeeded" && payload.workItemId)
			await recordWorkDecisionContinuation(context.db, {
				orgId: organizationId,
				workItemId: payload.workItemId,
				kind: "approval",
				requestId: approval.id,
				responseId: approval.id,
				at: finishedAt,
			}).catch((error) => {
				// The side effect already ran; a wake failure must not relabel it as failed.
				console.warn("[approvals] Work continuation signal failed", {
					approvalRequestId: approval.id,
					error: errorMessage(error),
				});
			});
		const requestingPrincipal = payload.requestingAgent?.principalId;
		const replayAgentId =
			payload.target.transport === "rpc" &&
			typeof requestingPrincipal === "string"
				? requestingPrincipal
				: undefined;
		const replayTediId =
			typeof payload.requestingTedi?.tediId === "string"
				? payload.requestingTedi.tediId
				: undefined;
		await insertAuditEvent(context.db, {
			organizationId,
			actorId:
				replayAgentId ??
				replayTediId ??
				payload.initiatedByUserId ??
				approvingUserId(approval.resolvedBy) ??
				"approvals",
			actorType: replayAgentId
				? "external_agent"
				: replayTediId
					? "tedi"
					: "user",
			action:
				observed.outcome === "succeeded"
					? "approval.executed"
					: "approval.execution_failed",
			resourceType: "approval_request",
			resourceId: approval.id,
			metadata: toJsonRecord({
				source: "approvals.settleOwnerToolCallApproval",
				appSlug: payload.appSlug,
				toolId: payload.toolId,
				approvedBy: approval.resolvedBy,
				...attempt,
				...(record.summary
					? { summary: ownerToolExecutionSummary(payload.toolId, null) }
					: {}),
				...(record.error ? { error: "Approved tool execution failed" } : {}),
				...(progress
					? {
							run: runNumber,
							continued,
							totals: progress.state.totals,
							...(observed.outcome === "succeeded" &&
							isRecord(observed.data) &&
							typeof observed.data.purgeId === "string"
								? { purgeId: observed.data.purgeId }
								: {}),
						}
					: {}),
			}),
		}).catch((error) => {
			console.warn("[approvals] owner tool call audit failed", {
				approvalRequestId: approval.id,
				error: errorMessage(error),
			});
		});
		return continued ? "queued" : observed.outcome;
	};
	const fail = (
		error: string,
		retryable = false,
		actionBy?: OwnerToolApprovalExecution["actionBy"],
		credentialFailureBeforeDispatch = false,
	) =>
		finish(
			{ status: "failed", error, retryable, ...(actionBy ? { actionBy } : {}) },
			{ outcome: "failed", error, credentialFailureBeforeDispatch },
		);

	try {
		if (Date.parse(approval.expiresAt) <= Date.now())
			return fail(
				"The approval expired before the call could run. Request a new approval.",
			);
		if (isWorkGmailDraftApproval(approval.payload)) {
			const result = await executeWorkGmailDraftApproval(context, approval);
			const summary = `Verified unsent Gmail draft ${result.draftId}. No message was sent and no grant was added.`;
			return finish(
				{ status: "executed", summary },
				{ outcome: "succeeded", data: result },
			);
		}
		if (isWorkPlatformApproval(approval.payload)) {
			const result = await executeWorkPlatformApproval(context, approval);
			const approver = approvingUserId(approval.resolvedBy)!;
			const summary = `Platform administrator ${approver} approved and ran ${payload.toolId} for ${String(payload.args.endpoints)}. Schema sync queued as ${result.workflowId}.`;
			if (payload.workItemId)
				await addWorkItemComment(context.db, {
					id: crypto.randomUUID(),
					workItemId: payload.workItemId,
					orgId: organizationId,
					authorType: "system",
					authorId: "approvals",
					body: summary,
					metadata: {
						approvalRequestId: approval.id,
						workflowId: result.workflowId,
						approvedBy: approval.resolvedBy,
					},
					recordActivity: true,
					opensOwnerUpdate: false,
					createdAt: nowIso(),
				}).catch((error) =>
					console.warn("[approvals] Work execution notice failed", {
						approvalRequestId: approval.id,
						error: errorMessage(error),
					}),
				);
			return finish(
				{ status: "executed", summary },
				{ outcome: "succeeded", data: result },
			);
		}
		// Apply-time access: the requester still holds the authority that parked
		// the call, and the person who approved it still may approve. The
		// gateway repeats both checks when it consumes the approval.
		if (
			!payload.initiatedByUserId ||
			!(await activeOwnerOrAdmin(
				context,
				organizationId,
				payload.initiatedByUserId,
			))
		)
			return fail("The requester is no longer an active owner or admin");
		// A standing delegate decides for the Work owner; recheck that authority
		// now, and run with the owner's approval only while it still holds.
		const delegatedReceipt = DelegatedApprovalReceiptSchema.safeParse(
			approval.payload.delegatedApproval,
		).data;
		const delegated = delegatedReceipt
			? await runtimeApprovalDelegate(context, approval, delegatedReceipt)
			: null;
		if (delegatedReceipt && !delegated)
			return fail(
				"The standing delegation changed; ask the owner to review this call",
			);
		const delegatingOwner = approval.payload.approverUserId;
		const approvedBy = delegated
			? typeof delegatingOwner === "string"
				? delegatingOwner
				: undefined
			: approvingUserId(approval.resolvedBy);
		if (
			!approvedBy ||
			!(await activeOwnerOrAdmin(context, organizationId, approvedBy))
		)
			return fail("The approver is no longer an active owner or admin");
		const organization = await getOrganizationById(context.db, organizationId);
		if (!organization) return fail("Organization not found");
		const agentConnectionCall =
			payload.target.transport === "mcp" && Boolean(payload.requestingAgent);
		const actingUserId = agentConnectionCall
			? approvedBy
			: payload.initiatedByUserId;
		// The approver's own grant allows an agent's or a tedi's connection call.
		// The tedi then uses its own connection, so no person's token is sent.
		const approverConnectionCall =
			agentConnectionCall ||
			(payload.target.transport === "mcp" && Boolean(payload.requestingTedi));
		const connectionGrant = hasVerifiedRequesterGrant(
			context,
			payload,
			approverConnectionCall ? approvedBy : actingUserId,
			organizationId,
		);
		const verifiedConnectionExecute =
			connectionGrant && !payload.requestingTedi;
		const verifiedConnectionAdmin =
			verifiedConnectionExecute &&
			Array.isArray(context.user?.scopes) &&
			context.user.scopes.includes("connections.admin");
		if (payload.target.transport === "mcp" && !connectionGrant)
			return fail(
				approverConnectionCall
					? "The approving owner must execute with their own verified connections.execute grant; no provider call was made"
					: "The requester must retry with a verified connections.execute grant; no provider call was made",
				false,
				approverConnectionCall ? undefined : "requester",
			);
		const timings: KernelWriteExecutorTimings = {};
		const result = await activeOwnerToolExecutor({
			env: context.env,
			payload: {
				appSlug: ownerToolReplayAppSlug({
					appSlug: payload.appSlug,
					organizationId,
					organizationSlug: organization.slug,
				}),
				toolId: payload.toolId,
				target: payload.target,
				args: payload.args,
				organizationId,
				initiatedByUserId: actingUserId,
				...(agentConnectionCall
					? { approvalRequesterUserId: payload.initiatedByUserId }
					: {}),
			},
			approvalRequestId: approval.id,
			verifiedConnectionExecute,
			verifiedConnectionAdmin,
			...(verifiedConnectionExecute
				? {
						verifiedHumanBearerToken:
							(context.serviceBindingPrincipal === "mcp-edge" &&
							context.headers.get("X-Tedix-Caller-Type") === "mcp-edge-user"
								? context.headers.get("X-Forwarded-Authorization")
								: context.headers.get("Authorization")
							)?.match(/^Bearer\s+(.+)$/i)?.[1] ??
							extractTokenFromCookie(context.headers.get("Cookie"), "DS") ??
							undefined,
					}
				: {}),
			timings,
		});
		if (result.ok)
			return finish(
				{
					status: "executed",
					summary: ownerToolExecutionSummary(
						payload.toolId,
						result.cmsDraftPreviewSite ? null : result.data,
					),
				},
				{
					outcome: "succeeded",
					data: result.data,
					cmsDraftPreviewSite: result.cmsDraftPreviewSite,
				},
			);
		// Only the gateway's pre-dispatch rate refusal is safe to redrive automatically.
		const rateWait = result.rateLimitRetryAfterSeconds;
		if (rateWait) {
			const nextAttemptAt = new Date(
				Date.now() + rateWait * 1000,
			).toISOString();
			if (Date.parse(nextAttemptAt) >= Date.parse(approval.expiresAt))
				return fail(
					"The tool limit could not clear before this approval expires. Request a new approval.",
				);
			const queued = await recordOwnerToolApprovalExecution(context.db, {
				id: approval.id,
				organizationId,
				execution: { status: "queued", startedAt, nextAttemptAt, ...attempt },
			});
			if (!queued)
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Approval queue position could not be recorded",
				});
			return "queued";
		}
		return fail(
			result.error.slice(0, 500),
			result.retryable === true,
			undefined,
			result.credentialFailureBeforeDispatch === true,
		);
	} catch (error) {
		const message = errorMessage(error);
		console.warn("[approvals] owner tool call settle failed", {
			approvalRequestId: approval.id,
			error: message,
		});
		return fail(
			message.slice(0, 500),
			!isWorkGmailDraftApproval(approval.payload),
		);
	}
}
