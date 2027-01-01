import {
	KernelAcceptanceCheckSchema,
	type KernelAcceptanceCheck,
	type KernelRequestPolicy,
} from "@tedix/api-contract/schemas/kernel-request";
import { getKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import type { listDueKernelRequestsWithHomeRuns } from "@tedix/db/queries/kernel-requests/scheduling";
import {
	publishKernelRequestReport,
	projectKernelRequestOnHomeRun,
} from "@tedix/db/queries/kernel-requests/home";
import type { KernelRequestRow } from "@tedix/db/schema/kernel-requests";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../rpc/orpc";
import { applyKernelRequestEvent, driveKernelRequest } from "./request-driver";
import {
	kernelRequestReportMessageId,
	kernelRequestAcceptanceReport,
	kernelWorkOrder,
} from "./request-coordinator";
import { kernelAcceptanceReader } from "./request-target-readers";
import {
	KernelReconcileDeferred,
	kernelReconcileRead,
} from "./request-reconcile-budget";

const HOME_REPLY_GRACE_MS = 15 * 60_000;

/** Execution links come from canonical Work or the admitted Home submission. */
export async function reconcileHomeKernelRequest(
	context: BaseContext,
	initial: KernelRequestRow,
	policy: KernelRequestPolicy,
	sourceRun?: KernelRuntimeRun | null,
	canonical?: Pick<
		Awaited<ReturnType<typeof listDueKernelRequestsWithHomeRuns>>[number],
		"work" | "attempt"
	>,
) {
	let row = initial;
	if (
		row.sourceKind !== "home" ||
		row.snapshot.state === "learned" ||
		row.snapshot.state === "cancelled"
	)
		return row;
	const run =
		sourceRun === undefined
			? await getKernelRuntimeRun(context.db, {
					id: row.sourceId,
					organizationId: row.organizationId,
				})
			: sourceRun;
	if (!run) return row;
	if (run.id !== row.sourceId || run.organizationId !== row.organizationId)
		throw new Error("Home source scope mismatch");
	const project = async () => {
		if (
			run.metadata?.kernelRequestId !== row.id ||
			JSON.stringify(run.metadata?.kernelRequestAcceptance) !==
				JSON.stringify(row.snapshot)
		)
			await projectKernelRequestOnHomeRun(context.db, row);
	};
	const workItemId =
		run.metadata?.workItemId ?? run.runtimeMetadata?.workItemId;
	if (typeof workItemId !== "string") {
		// Delegations must retain their canonical Work ownership, including while
		// dispatch is still establishing its link. Native answers use Home's ledger.
		if (run.delegatedTediId || run.childRunId || row.snapshot.workItemId)
			return row;
		return (await import("./request-home-native")).reconcileNativeHomeRequest(
			context,
			row,
			policy,
			run,
		);
	}
	const { work, attempt } =
		canonical ??
		(await (async () => {
			const [work, attempts] = await Promise.all([
				getWorkItemById(context.db, workItemId, row.organizationId),
				listWorkItemAttempts(context.db, {
					orgId: row.organizationId,
					workItemId,
					limit: 1,
				}),
			]);
			return { work, attempt: attempts.data[0] };
		})());
	if (!work) return row;
	const now = () => new Date().toISOString();
	if (row.snapshot.state === "received")
		row = await applyKernelRequestEvent(
			context.db,
			row,
			{ kind: "file", workItemId },
			policy,
			now(),
		);
	if (
		row.snapshot.state === "filed" ||
		(row.snapshot.state === "verifying" && row.snapshot.checks.length === 0)
	) {
		const checks: KernelAcceptanceCheck[] = row.snapshot.checks.length
			? row.snapshot.checks.map((c) => KernelAcceptanceCheckSchema.parse(c))
			: [{ kind: "home_response" }];
		row = await applyKernelRequestEvent(
			context.db,
			row,
			{
				kind: "brief",
				revision: Math.max(work.version, row.snapshot.briefRevision + 1),
				checks,
				workOrder: kernelWorkOrder(work, checks, {
					kind: "home",
					sourceId: row.sourceId,
				}),
			},
			policy,
			now(),
		);
	}
	if (!attempt) return row;
	if (row.snapshot.state === "briefed")
		row = await applyKernelRequestEvent(
			context.db,
			row,
			{ kind: "start", attemptId: attempt.id },
			policy,
			now(),
		);
	if (row.snapshot.attemptId && row.snapshot.attemptId !== attempt.id)
		row = await applyKernelRequestEvent(
			context.db,
			row,
			{
				kind: "successor",
				previousAttemptId: row.snapshot.attemptId,
				attemptId: attempt.id,
			},
			policy,
			now(),
		);
	// The cloud Attempt released its lease so the runner can be admitted.
	// Keep the request running until that successor has a result.
	const reader = kernelAcceptanceReader(context, row, policy);
	const replyGraceEndsAt =
		(Date.parse(attempt.finishedAt ?? "") || 0) + HOME_REPLY_GRACE_MS;
	// Only the scheduled path catches reader failures and records retry state.
	const countReplyFailure = () =>
		canonical !== undefined && Date.now() >= replyGraceEndsAt;
	const readHomeResponse = async () => {
		try {
			return await kernelReconcileRead(() => reader.readHomeResponse!());
		} catch (error) {
			// After the grace period, even repeatedly timing out must spend the
			// scheduler's reader-recovery budget.
			if (error instanceof KernelReconcileDeferred && countReplyFailure())
				throw new Error("Home reply lookup timed out", { cause: error });
			throw error;
		}
	};
	if (
		(attempt.outcome === "succeeded" ||
			(attempt.outcome === "landed_unverified" &&
				run.metadata?.handedToRunner === true)) &&
		row.snapshot.checks.every((c) => c.kind === "home_response") &&
		(row.snapshot.state === "running" || row.snapshot.state === "verifying") &&
		!row.snapshot.delivery
	) {
		// Work can settle before Home writes its reply. After the grace period
		// let the scheduler count failed reads against maxReaderAttempts.
		try {
			if (
				(run.status !== "completed" && run.metadata?.handedToRunner !== true) ||
				run.conversationId !== row.conversationId ||
				!run.outputMessageId
			)
				throw new Error("Home response is not settled");
			await readHomeResponse();
		} catch (error) {
			if (countReplyFailure() || error instanceof KernelReconcileDeferred)
				throw error;
			await project();
			return row;
		}
	}
	row =
		(await driveKernelRequest(
			context.db,
			row,
			policy,
			{
				readExecution: async () => {
					const latest = (
						await listWorkItemAttempts(context.db, {
							orgId: row.organizationId,
							workItemId,
							limit: 1,
						})
					).data[0];
					return {
						attemptId: latest?.id ?? "unavailable",
						outcome:
							latest?.outcome === "cancelled" &&
							latest.metadata.cloudPushHandoff
								? null
								: latest?.outcome === "expired" ||
									  latest?.outcome === "rejected"
									? "failed"
									: (latest?.outcome ?? null),
					};
				},
				deliverReport: async (current, intentId) => {
					// The source is read again immediately before delivery; target readers already checked its ACLs.
					const fresh = await getKernelRequest(context.db, current);
					if (
						fresh?.snapshot.acceptanceKey !== current.snapshot.acceptanceKey ||
						fresh.snapshot.delivery?.intentId !== intentId
					)
						throw new Error("Acceptance superseded before delivery");
					// A reply-only check is acknowledged by the reply itself. A separate
					// report would post an internal receipt key into the chat.
					if (
						current.snapshot.checks.every((c) => c.kind === "home_response")
					) {
						const receipt = await readHomeResponse();
						if (receipt.attemptId !== current.snapshot.attemptId)
							throw new Error("Home attempt superseded");
						return { status: "acknowledged", receiptRef: receipt.receiptRef };
					}
					const event = await publishKernelRequestReport(context.db, {
						...current,
						expectedVersion: current.version,
						acceptanceKey: current.snapshot.acceptanceKey!,
						attemptId: current.snapshot.attemptId!,
						workItemId,
						intentId,
						conversationId: current.conversationId!,
						runId: current.sourceId,
						messageId: kernelRequestReportMessageId(current.sourceId),
						now: now(),
						payload: {
							role: "assistant",
							channel: "home",
							content: kernelRequestAcceptanceReport(
								current.snapshot,
								workItemId,
							),
							metadata: {
								kernelRequestAcceptance: toJsonRecord(current.snapshot),
								requestId: current.id,
							},
						},
					});
					if (!event) throw new Error("Source report was not acknowledged");
					await (
						await import("../rpc/routers/kernel/conversation-index-writes")
					).applyKernelConversationEvent(context.db, event);
					await (
						await import("../rpc/routers/kernel/kernel-event-writes")
					).showReplyInAskedChat(context, event);
					return { status: "acknowledged", receiptRef: event.id };
				},
			},
			reader,
			now,
		)) ?? row;
	await project();
	if (
		row.snapshot.state === "verifying" &&
		(row.snapshot.outcome === "failed" ||
			(row.snapshot.probeAttempts ?? 0) >= policy.maxProbeAttempts)
	) {
		await addWorkItemCommentIfAbsent(context.db, {
			id: `${row.id}:${row.snapshot.acceptanceKey}:repair`,
			orgId: row.organizationId,
			workItemId,
			authorType: "system",
			body: `Kernel acceptance ${row.snapshot.outcome}. Next owner: ${policy.nextOwner}. Repair the named target or restore its reader through a freshly admitted corrective execution. Preserve this request and prior execution settlement. Detailed checks remain in the originating conversation.`,
			createdAt: now(),
		});
	}
	return row;
}
