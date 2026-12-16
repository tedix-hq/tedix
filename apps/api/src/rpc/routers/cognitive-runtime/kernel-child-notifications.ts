import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { enqueueKernelChildWake } from "@tedix/db/queries/cognitive-runtime";
import type { KernelDO } from "../../../kernel/kernel-do";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { nowIso } from "./events-policy";

// ─────────────────────────────────────────────────────────────────────────────
// Inbox-wake helpers.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Notify the parent Home KernelDO that a child run reached a terminal state.
 *
 * Safety invariants:
 *   - Verifies childOrgId === organizationId before any write (cross-org guard).
 *   - Writes to kernel_wake_queue then calls KernelDO.scheduleWakeAlarm via
 *     the DO binding — the DO verifies org on its side too.
 *   - All failures are fail-soft (warn + return) — a wake failure must never
 *     affect the caller's response.
 */
export async function notifyKernelChildComplete(
	context: BaseContext,
	input: {
		childRunId: string;
		childStatus: "completed" | "failed" | "canceled";
		/** Organization that owns the child run (from child's tedi row). */
		childOrganizationId: string;
		/** Organization that owns the parent conversation (from wake metadata). */
		parentOrganizationId: string;
		parentConversationId: string;
	},
): Promise<void> {
	// Cross-org guard: both sides must belong to the same org.
	if (input.childOrganizationId !== input.parentOrganizationId) {
		console.warn("[inboxWake] org mismatch — dropping cross-org wake", {
			childOrg: input.childOrganizationId,
			parentOrg: input.parentOrganizationId,
			childRunId: input.childRunId,
		});
		return;
	}
	const organizationId = input.childOrganizationId;
	const queueId = `wake:${organizationId}:${input.parentConversationId}:${input.childRunId}`;
	try {
		await enqueueKernelChildWake(context.db, {
			id: queueId,
			organizationId,
			parentConversationId: input.parentConversationId,
			childRunId: input.childRunId,
			childStatus: input.childStatus,
			queuedAt: nowIso(),
			wakeKind: "child_completed",
		});
	} catch (error) {
		console.warn("[inboxWake] wake-queue insert failed", {
			exception: safeExceptionTopology(error),
		});
		return;
	}
	// Call KernelDO.scheduleWakeAlarm via DO binding (fail-soft).
	try {
		const kernel = (
			context.env as unknown as {
				KERNEL?: DurableObjectNamespace<KernelDO>;
			}
		).KERNEL;
		if (!kernel) return;
		const stub = durableObjectStubByName(kernel, context.env, organizationId);
		await stub.scheduleWakeAlarm(
			input.parentConversationId,
			input.childRunId,
			input.childStatus,
		);
	} catch (error) {
		console.warn("[inboxWake] DO scheduleWakeAlarm failed", {
			exception: safeExceptionTopology(error),
		});
	}
}

export async function notifyKernelChildApprovalBlock(
	context: BaseContext,
	input: {
		childRunId: string;
		childOrganizationId: string;
		parentOrganizationId: string;
		parentConversationId: string;
		approvalRequestId: string;
		delegatedTediId?: string | null;
		blocked: boolean;
	},
): Promise<void> {
	if (input.childOrganizationId !== input.parentOrganizationId) {
		console.warn("[childApproval] org mismatch — dropping mirror", {
			childOrg: input.childOrganizationId,
			parentOrg: input.parentOrganizationId,
			childRunId: input.childRunId,
		});
		return;
	}
	try {
		const kernel = (
			context.env as unknown as {
				KERNEL?: DurableObjectNamespace<KernelDO>;
			}
		).KERNEL;
		if (!kernel) return;
		const stub = durableObjectStubByName(
			kernel,
			context.env,
			input.parentOrganizationId,
		);
		if (input.blocked) {
			await stub.mirrorChildApprovalBlocked({
				parentConversationId: input.parentConversationId,
				childRunId: input.childRunId,
				approvalRequestId: input.approvalRequestId,
				delegatedTediId: input.delegatedTediId ?? null,
			});
		} else {
			await stub.clearChildApprovalBlocked({
				parentConversationId: input.parentConversationId,
				childRunId: input.childRunId,
				approvalRequestId: input.approvalRequestId,
			});
		}
	} catch (error) {
		console.warn("[childApproval] KernelDO mirror failed", {
			exception: safeExceptionTopology(error),
		});
	}
}
