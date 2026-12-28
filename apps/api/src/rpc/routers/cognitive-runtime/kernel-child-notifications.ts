import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { enqueueKernelChildWake } from "@tedix/db/queries/cognitive-runtime";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { nowIso } from "./events-policy";

const DIRECT_NOTIFICATION_TIMEOUT_MS = 1_000;

async function notifyKernel(
	context: BaseContext,
	organizationId: string,
	failureMessage: string,
	notify: (
		stub: ReturnType<CloudflareEnv["KERNEL"]["get"]>,
	) => Promise<unknown>,
): Promise<void> {
	const warn = (error: unknown) => {
		console.warn(failureMessage, { exception: safeExceptionTopology(error) });
	};
	try {
		const kernel = context.env.KERNEL;
		if (!kernel) return;
		const pending = notify(
			durableObjectStubByName(kernel, context.env, organizationId),
		).catch(warn);
		if (context.waitUntil) {
			context.waitUntil(pending);
		} else {
			await withTimeout(
				pending,
				DIRECT_NOTIFICATION_TIMEOUT_MS,
				"Kernel child notification",
			);
		}
	} catch (error) {
		warn(error);
	}
}

/**
 * Notify the parent Home KernelDO that a child run reached a terminal state.
 *
 * Safety invariants:
 *   - Verifies childOrgId === organizationId before any write (cross-org guard).
 *   - Writes to kernel_wake_queue before asking KernelDO to schedule the
 *     alarm in the background. Direct callers without waitUntil wait briefly.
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
	await notifyKernel(
		context,
		organizationId,
		"[inboxWake] DO scheduleWakeAlarm failed",
		(stub) =>
			stub.scheduleWakeAlarm(
				input.parentConversationId,
				input.childRunId,
				input.childStatus,
			),
	);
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
	const approval = {
		parentConversationId: input.parentConversationId,
		childRunId: input.childRunId,
		approvalRequestId: input.approvalRequestId,
	};
	await notifyKernel(
		context,
		input.parentOrganizationId,
		"[childApproval] KernelDO mirror failed",
		(stub) =>
			input.blocked
				? stub.mirrorChildApprovalBlocked({
						...approval,
						delegatedTediId: input.delegatedTediId ?? null,
					})
				: stub.clearChildApprovalBlocked(approval),
	);
}
