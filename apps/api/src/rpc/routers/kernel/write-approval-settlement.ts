import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { runtimeApprovalDelegate } from "../../../services/delegated-runtime-approval";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import { listApprovalExecutionReceipts } from "@tedix/db/queries/approval-simulations";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { canonicalDigest } from "../../../lib/blueprint-digest";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { isSkillToolCallApproval, wakeSkillToolRun } from "../skill-tool-run";
import { settleOwnerToolCallApproval } from "./owner-tool-settle";
import { settleRepoCommitApprovalIfNeeded } from "./repo-commit-approval-settle";
import { homeRunProgress, nonNullRecord, nowIso } from "./runtime-shared";
import {
	closeWriteRunWithoutExecuting,
	type HomeWriteSettleScope,
} from "./write-approval-close";
import { executeAndSettleHomeWrite } from "./write-approval-execute";
import {
	approvingUserId,
	parseHomeToolWritePayload,
} from "./write-executor-owner-tool";
import {
	initiatingAgentMayStillAct,
	principalMayStillAct,
} from "./write-initiator-access";

const TERMINAL_WORKFLOW_STATUSES = new Set<InstanceStatus["status"]>([
	"complete",
	"errored",
	"terminated",
]);

/** Wake the durable continuation after D1 records the resolution latch. */
export async function signalApprovalWorkflow(
	context: BaseContext,
	approval: TediApprovalRequest,
): Promise<void> {
	if (isSkillToolCallApproval(approval.payload))
		return wakeSkillToolRun(context, approval);
	if (!approval.workflowId) return;
	let instance: WorkflowInstance | undefined;
	try {
		instance = await context.env.APPROVAL_WORKFLOW.get(approval.workflowId);
		await instance.sendEvent({
			type: "approval-resolution",
			payload: {
				approvalRequestId: approval.id,
				status: approval.status,
			},
		});
	} catch (error) {
		const status = instance
			? await instance.status().then(
					(details) => details.status,
					() => undefined,
				)
			: undefined;
		// A finished workflow has nothing left to wake.
		if (status && TERMINAL_WORKFLOW_STATUSES.has(status)) return;
		// A running workflow polls D1 even if the signal cannot be delivered.
		if (
			!status &&
			approval.actionType === HOME_MACHINE_WRITE_ACTION &&
			approval.status === "approved"
		) {
			try {
				const { startHomeMachineWriteApprovalWorkflow } =
					await import("../../../services/home-machine-write");
				await startHomeMachineWriteApprovalWorkflow(context.env, approval);
				return;
			} catch (startError) {
				console.error("Could not start the approved machine write workflow", {
					exception: safeExceptionTopology(startError),
				});
			}
		}
		console.error("Failed to signal approval workflow", {
			exception: safeExceptionTopology(error),
		});
	}
}

/**
 * Settle a resolved "home_tool_write" approval: execute the SERVER-STORED
 * call exactly once on approve, or close the Home run without executing on
 * reject/cancel. No-op for any other approval payload kind.
 *
 * CALLED BY tediApprovals.resolve/cancel AFTER the approval row transitioned
 * out of "pending" — that pending→resolved conditional update is the primary
 * exactly-once latch (a second resolve throws before reaching this hook). As
 * defense in depth this function also claims the Home run with a conditional
 * requires_approval→running update carrying a `kernelWriteExecutedAt` marker,
 * so a re-settle, a concurrent settle, or a canceled run can never execute
 * (or re-execute) the stored call.
 *
 * SECURITY: only `approval.payload` (server-stored at proposal time) reaches
 * the executor — the resolver's client input never does. Fail-soft: errors
 * are logged, never thrown back into the resolve response (the approval row
 * is already resolved at this point).
 */
export async function settleHomeToolWriteApproval(
	context: BaseContext,
	input: {
		approval: TediApprovalRequest;
		status: "approved" | "rejected" | "cancelled";
		onSettledMessage?: (event: KernelRuntimeEvent) => void;
		onSettledTerminal?: (event: KernelRuntimeEvent) => void;
		holdAfterSettle?: (work: Promise<void>) => void;
	},
	admittedMetadata?: Record<string, unknown> & {
		kernelWriteExecutedAt: string;
	},
): Promise<
	"succeeded" | "failed" | "queued" | "closed" | "unknown" | "not_applicable"
> {
	// repo_commit_write payloads execute in the tedi DO, never through the MCP
	// executor on this path. The API approval row is the exactly-once latch; once
	// it resolves, trigger the owning DO to drain its local changeset ledger.
	if (await settleRepoCommitApprovalIfNeeded(context, input))
		return "not_applicable";
	// An owner's parked gateway call runs through the same settle point, so
	// every resolve path executes it exactly once with no second hook.
	const ownerToolCall = await settleOwnerToolCallApproval(context, input);
	if (ownerToolCall !== "not_applicable") return ownerToolCall;
	const payload = parseHomeToolWritePayload(input.approval.payload);
	if (!payload) return "not_applicable";
	if (payload.organizationId !== input.approval.orgId) {
		console.warn("[kernelRuntime] kernel write payload org mismatch", {
			approvalRequestId: input.approval.id,
		});
		return "unknown";
	}
	const canonicalInputHash = `sha256:${await canonicalDigest(payload)}`;
	const settledAt = nowIso();
	try {
		const run = admittedMetadata
			? { metadata: admittedMetadata }
			: await getKernelRuntimeRun(context.db, {
					id: payload.homeRunId,
					organizationId: payload.organizationId,
				});
		if (!run) {
			console.warn("[kernelRuntime] kernel write run not found", {
				approvalRequestId: input.approval.id,
				homeRunId: payload.homeRunId,
			});
			return "unknown";
		}
		const runMetadata = nonNullRecord(run.metadata) ?? {};
		// Idempotency marker: once a write executed (or started executing), no
		// resolution path may execute again.
		if (!admittedMetadata && runMetadata.kernelWriteExecutedAt) {
			const existingReceipts = await listApprovalExecutionReceipts(context.db, {
				organizationId: input.approval.orgId,
				approvalRequestId: input.approval.id,
			});
			const existingReceipt = existingReceipts.find(
				(receipt) => receipt.canonicalInputHash === canonicalInputHash,
			);
			return existingReceipt
				? existingReceipt.outcome === "succeeded"
					? "succeeded"
					: "failed"
				: "unknown";
		}

		const assistantMessageId = `${payload.homeRunId}:home-write:assistant`;
		const proposalSummary = {
			appSlug: payload.appSlug,
			toolName: payload.toolName,
			args: payload.args,
		};

		const scope: HomeWriteSettleScope = {
			payload,
			approval: input.approval,
			runMetadata,
			settledAt,
			assistantMessageId,
			proposalSummary,
		};
		const closeWithoutExecuting = (close: {
			preview: string;
			content: string;
			approvalStatus: string;
		}) => closeWriteRunWithoutExecuting(context, scope, close);

		if (input.status !== "approved") {
			const outcome = input.status === "cancelled" ? "withdrawn" : "rejected";
			return closeWithoutExecuting({
				preview: `Kernel write ${outcome} — nothing was executed.`,
				content: `The proposed write \`${payload.toolName}\` on ${payload.appSlug} was ${outcome} — nothing was executed.`,
				approvalStatus: input.status,
			});
		}

		// A deferred approval can outlive the starting member or agent's access.
		// The admitted path runs inside the initiator's own authenticated turn.
		if (
			!admittedMetadata &&
			((payload.initiatedByUserId &&
				!(await principalMayStillAct(
					context,
					payload.organizationId,
					payload.initiatedByUserId,
					"os:run",
				))) ||
				(payload.initiatedByAgentPrincipalId &&
					!(await initiatingAgentMayStillAct(
						context,
						payload.organizationId,
						payload.initiatedByAgentPrincipalId,
					))))
		) {
			console.warn("[kernelRuntime] kernel write initiator lost access", {
				approvalRequestId: input.approval.id,
				homeRunId: payload.homeRunId,
			});
			return closeWithoutExecuting({
				preview:
					"Kernel write not executed — the initiator no longer has access.",
				content: `The approved write \`${payload.toolName}\` on ${payload.appSlug} was not executed: the initiator no longer has access to this organization.`,
				approvalStatus: "initiator_revoked",
			});
		}
		// An agent-started run has no initiating member. Its receipt is bound to the
		// approving human instead, so the same apply-time re-check applies to
		// them: still an active member who may approve. Their personal
		// credential and scopes are never used; the write carries only the
		// approved tool's authority on the tenant credential. An approver
		// resolving in their own authenticated request just passed the resolve
		// guard; a deferred settlement re-reads their membership.
		const delegatedReceipt = DelegatedApprovalReceiptSchema.safeParse(
			input.approval.payload.delegatedApproval,
		).data;
		const delegated = delegatedReceipt
			? await runtimeApprovalDelegate(context, input.approval, delegatedReceipt)
			: null;
		if (delegatedReceipt && !delegated)
			return closeWithoutExecuting({
				preview:
					"The standing delegation changed; ask the owner to review this call.",
				content: "The delegated approval no longer has authority. Nothing ran.",
				approvalStatus: "approver_revoked",
			});
		// A key resolving in this request has passed the scope check. Its id
		// belongs in the approval record, but it cannot stand in for a user.
		const approvedByCurrentKey =
			context.authType === "apikey" &&
			context.apiKey !== undefined &&
			context.apiKey.id === input.approval.resolvedBy;
		const approvedByUserId =
			delegated || approvedByCurrentKey
				? undefined
				: approvingUserId(input.approval.resolvedBy);
		const approverActsNow =
			approvedByUserId !== undefined &&
			approvedByUserId ===
				(context.gatewayEndUserId ?? context.user?.sub ?? context.authType);
		if (
			!admittedMetadata &&
			!payload.initiatedByUserId &&
			approvedByUserId &&
			!approverActsNow &&
			!(await principalMayStillAct(
				context,
				payload.organizationId,
				approvedByUserId,
				"os:approve",
			))
		) {
			console.warn("[kernelRuntime] kernel write approver lost access", {
				approvalRequestId: input.approval.id,
				homeRunId: payload.homeRunId,
			});
			return closeWithoutExecuting({
				preview:
					"Kernel write not executed — the person who approved it no longer has access.",
				content: `The approved write \`${payload.toolName}\` on ${payload.appSlug} was not executed: the person who approved it no longer has access to this organization.`,
				approvalStatus: "approver_revoked",
			});
		}

		// Approved: claim the run exactly once (requires_approval → running with
		// the executed-marker). A re-settle or a cancel-race loses this update
		// and never executes.
		const writeClaimedAt = admittedMetadata?.kernelWriteExecutedAt ?? settledAt;
		const claimMetadata = {
			...runMetadata,
			approvalStatus: "approved",
			approvalResolvedAt: settledAt,
			kernelWriteExecutedAt: writeClaimedAt,
		};
		const runningProgress = homeRunProgress({
			eventCount: 0,
			status: "running",
		});
		const claimed = admittedMetadata
			? true
			: await transitionKernelRuntimeRunStatus(context.db, {
					id: payload.homeRunId,
					organizationId: payload.organizationId,
					fromStatus: "requires_approval",
					patch: {
						status: "running",
						progressValue: runningProgress.current,
						progressLabel: runningProgress.label,
						progressDetail: runningProgress.detail,
						updatedAt: settledAt,
						metadata: claimMetadata,
					},
				});
		if (!claimed) {
			console.warn("[kernelRuntime] kernel write already settled — skipping", {
				approvalRequestId: input.approval.id,
				homeRunId: payload.homeRunId,
			});
			return "unknown";
		}

		return await executeAndSettleHomeWrite(context, scope, input, {
			admittedMetadata,
			claimMetadata,
			writeClaimedAt,
			canonicalInputHash,
			delegated,
			approvedByUserId,
		});
	} catch (error) {
		console.warn("[kernelRuntime] kernel write settle failed", {
			approvalRequestId: input.approval.id,
			exception: safeExceptionTopology(error),
		});
		return "unknown";
	}
}
