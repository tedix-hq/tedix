import { requireDelegatedChildTerminalReceipt } from "../kernel/delegation-recovery";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { KERNEL_DELEGATE_ENQUEUE_BUDGET_MS } from "../kernel/delegation-work-item";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	renderDelegationWorkOrderMessage,
	withOriginalDelegationRequest,
} from "../kernel/delegation-work-order";
import { auditActor } from "../../audit-helpers";
import {
	errorMessage,
	homeRunProgress,
	nonNullRecord,
	nowIso,
	offsetIso,
	predictAgentRunId,
	stringFromPayload,
	withTimeout,
} from "../kernel/runtime-shared";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { insertKernelRuntimeRun } from "../kernel/kernel-run-rows";
import { recordHomeDelegationDispatchFailure } from "../kernel/run-store-dispatch-failure";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { settleKernelSubmission } from "../../../kernel/runtime-submission-bridge";
import { toJsonRecord } from "@tedix/db/utils/json";
import { kernelDelegateRunner } from "./delegation-runners";
import { readKernelUserMessageContent } from "./run-reads-streams";
import { internalDelegationContext } from "./delegation-context";

/**
 * Retry a failed delegated Home run by creating a NEW run row with a fresh
 * idempotency key and re-dispatching the same delegation work order to the
 * same target tedi. The original failed run is left untouched (immutable audit
 * trail). Guard: only valid when the run is terminal "failed" AND carries both
 * a `delegatedTediId` and a `delegationWorkOrder` in its metadata.
 *
 * Double-dispatch prevention: the new run id is a fresh `crypto.randomUUID()`,
 * so two concurrent POSTs produce two independent rows with distinct ids.
 * If an operator wants true idempotency they should cancel one immediately after.
 * This is intentional — retrying a failed run is an operator action, not a
 * machine re-enqueue, and the "deduplicate by key" pattern would silently drop
 * the second retry click when both actually need to proceed after the first
 * also fails.
 */

export /**
 * Retry a failed delegated Home run by creating a NEW run row with a fresh
 * idempotency key and re-dispatching the same delegation work order to the
 * same target tedi. The original failed run is left untouched (immutable audit
 * trail). Guard: only valid when the run is terminal "failed" AND carries both
 * a `delegatedTediId` and a `delegationWorkOrder` in its metadata.
 *
 * Double-dispatch prevention: the new run id is a fresh `crypto.randomUUID()`,
 * so two concurrent POSTs produce two independent rows with distinct ids.
 * If an operator wants true idempotency they should cancel one immediately after.
 * This is intentional — retrying a failed run is an operator action, not a
 * machine re-enqueue, and the "deduplicate by key" pattern would silently drop
 * the second retry click when both actually need to proceed after the first
 * also fails.
 */
async function retryKernelRunCore(
	context: BaseContext,
	input: {
		organizationId: string;
		run: KernelRuntimeRun;
	},
): Promise<{
	run: HomeRun;
	newRunId: string;
}> {
	const { organizationId } = input;
	const existingRun = input.run;

	// Guard 1: only terminal failed or stopped runs can be retried. A stopped
	// delegation is how a person restarts one that stalled.
	if (existingRun.status !== "failed" && existingRun.status !== "canceled") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Home run ${existingRun.id} is "${existingRun.status}" — only failed or stopped runs can be retried`,
		);
	}

	// Guard 2: must have a delegatedTediId and a delegationWorkOrder.
	const existingMetadata = nonNullRecord(existingRun.metadata) ?? {};
	const delegatedTediId =
		existingRun.delegatedTediId ??
		(typeof existingMetadata.delegatedTediId === "string"
			? existingMetadata.delegatedTediId
			: null);
	const storedDelegationWorkOrder = nonNullRecord(
		existingMetadata.delegationWorkOrder,
	);
	if (!delegatedTediId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Home run ${existingRun.id} cannot be retried: no delegatedTediId on the failed run`,
		);
	}
	if (!storedDelegationWorkOrder) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Home run ${existingRun.id} cannot be retried: no delegationWorkOrder on the failed run (only delegation runs are retryable)`,
		);
	}
	const workItemId =
		stringFromPayload(storedDelegationWorkOrder.workItemId) ??
		stringFromPayload(existingMetadata.workItemId) ??
		stringFromPayload(nonNullRecord(existingRun.runtimeMetadata)?.workItemId);

	await requireDelegatedChildTerminalReceipt(context, {
		organizationId,
		delegatedTediId,
		childRunId: existingRun.childRunId,
	});

	// A summary is not a recoverable source request. Read the original event
	// before creating a new run or dispatching a child.
	const sourceContent = await readKernelUserMessageContent(context, {
		conversationId: existingRun.conversationId,
		organizationId,
		runId: existingRun.id,
	});
	if (!sourceContent) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home run ${existingRun.id} cannot be retried: its original request is unavailable`,
		);
	}
	const delegationWorkOrder = withOriginalDelegationRequest(
		storedDelegationWorkOrder,
		sourceContent,
	);
	const retriedAt = nowIso();
	const assistantAt = offsetIso(retriedAt, 1);
	const completedAt = offsetIso(retriedAt, 2);

	// Fresh run id — this is a NEW run, not a resurrection of the failed one.
	const newRunId = crypto.randomUUID();
	const userMessageId = `${newRunId}:input`;
	const assistantMessageId = `${newRunId}:assistant`;
	// The child request id for the dispatch runner; mirrors the respondApproval
	// path's `${run.id}:approved:${targetTediId}` pattern.
	const childClientRequestId = `${newRunId}:retry:${delegatedTediId}`;
	const predictedChildRunId = predictAgentRunId({
		clientRequestId: childClientRequestId,
		tediId: delegatedTediId,
	});
	// A run a person started with a tedi they picked is retried inside that
	// conversation's tedi session, with the person's message as written.
	const pickedByPerson =
		existingMetadata.pickedByPerson === true &&
		typeof delegationWorkOrder.sourceContent === "string";
	const retryMetadata = {
		source: "kernelRuntime.retryRun",
		...(pickedByPerson ? { pickedByPerson } : {}),
		...(pickedByPerson && typeof existingMetadata.modelRef === "string"
			? { modelRef: existingMetadata.modelRef }
			: {}),
		contentLength: sourceContent.length,
		idempotencyKey: newRunId,
		delegatedTediId,
		delegationWorkOrder,
		retriedFromRunId: existingRun.id,
		...(workItemId
			? {
					workItemId,
				}
			: {}),
		childRunId: predictedChildRunId,
		childConversationId: "agent:main:main",
		approvalRequestId: null,
		homePlan: null,
		homeDispatchPolicy: null,
		kernelRoute: null,
		kernelEvidence: null,
	};
	const runtimeMetadata = {
		...(nonNullRecord(existingRun.runtimeMetadata)?.requiredProofKind === "code"
			? { requiredProofKind: "code" }
			: {}),
		source: "kernelRuntime.retryRun",
		subject: "home",
		delegation: "retry",
		retriedFromRunId: existingRun.id,
		childRunId: predictedChildRunId,
		delegatedTediId,
		...(workItemId
			? {
					workItemId,
				}
			: {}),
	};

	// Persist-first: insert transcript events + run row before dispatching.
	await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: "message.received",
		conversationId: existingRun.conversationId,
		runId: newRunId,
		messageId: userMessageId,
		payload: {
			role: "user",
			content: sourceContent,
			channel: "home",
			metadata: {
				retried: true,
				retriedFromRunId: existingRun.id,
			},
		},
		runtimeMetadata,
		createdAt: retriedAt,
	});
	await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: "run.started",
		conversationId: existingRun.conversationId,
		runId: newRunId,
		messageId: userMessageId,
		payload: {
			status: "dispatched",
			inputMessageId: userMessageId,
			retriedFromRunId: existingRun.id,
		},
		runtimeMetadata,
		createdAt: retriedAt,
	});
	await insertKernelRuntimeRun(context, {
		id: newRunId,
		organizationId,
		conversationId: existingRun.conversationId,
		status: "running",
		inputMessageId: userMessageId,
		outputMessageId: assistantMessageId,
		delegatedTediId,
		childRunId: predictedChildRunId,
		childConversationId: "agent:main:main",
		progress: homeRunProgress({
			eventCount: 0,
			status: "running",
		}),
		metadata: retryMetadata,
		runtimeMetadata,
		startedAt: retriedAt,
		completedAt: null,
		createdAt: retriedAt,
		updatedAt: retriedAt,
	});

	// Dispatch to the target tedi using the SAME work order content the original
	// run used. Mirrors respondKernelDelegationRecommendationApprovalCore exactly.
	const internalContext = internalDelegationContext(context, organizationId);
	const childResult = await withTimeout(
		kernelDelegateRunner({
			context: internalContext,
			childRunId: childClientRequestId,
			content: pickedByPerson
				? sourceContent
				: renderDelegationWorkOrderMessage({
						fallbackContent: sourceContent,
						fallbackWorkOrderId: `work-order:${newRunId}`,
						label: "RETRY",
						workOrder: delegationWorkOrder,
					}),
			delegateToTediId: delegatedTediId,
			pickedByPerson,
			chatModelRef: stringFromPayload(existingMetadata.modelRef),
			metadata: {
				source: "kernelRuntime.retryRun",
				...(runtimeMetadata.requiredProofKind
					? { requiredProofKind: runtimeMetadata.requiredProofKind }
					: {}),
				homeConversationId: existingRun.conversationId,
				homeRunId: newRunId,
				homeMessageId: userMessageId,
				delegationWorkOrder,
				retriedFromRunId: existingRun.id,
				dispatchTrigger: "operator-retry",
				...(workItemId
					? {
							workItemId,
						}
					: {}),
			},
		}),
		KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
		"Home retry delegation dispatch",
	).catch((error) => ({
		childRunId: predictedChildRunId,
		childConversationId: undefined,
		error: errorMessage(error),
		status: "failed" as const,
		reason: undefined,
	}));
	if (childResult.status === "failed") {
		await recordHomeDelegationDispatchFailure(context, {
			childConversationId: childResult.childConversationId,
			childRunId: childResult.childRunId,
			conversationId: existingRun.conversationId,
			delegatedTediId,
			error: childResult.error ?? "Retry dispatch failed",
			existingMetadata: retryMetadata,
			organizationId,
			reason: childResult.reason ?? "dispatch_failed",
			runId: newRunId,
		});
	} else {
		// Update the new run row with the actual child run id from dispatch.
		await updateKernelRuntimeRunForOrg(context.db, {
			id: newRunId,
			organizationId,
			patch: {
				status: "queued",
				childRunId: childResult.childRunId,
				childConversationId: childResult.childConversationId ?? null,
				progressValue: 24,
				progressLabel: "Dispatched",
				progressDetail: "Retry work order delivered to the target tedi",
				latestEventKind: "run.started",
				latestEventAt: retriedAt,
				preview:
					"Retry dispatched to the target tedi; progress will stream into this work card.",
				completedAt: null,
				startedAt: retriedAt,
				updatedAt: retriedAt,
				metadata: toJsonRecord({
					...retryMetadata,
					childRunId: childResult.childRunId,
					childConversationId: childResult.childConversationId ?? null,
					delegationStatus: "queued",
					homeRetryDispatch: {
						childRunId: childResult.childRunId,
						dispatchedAt: retriedAt,
						retriedFromRunId: existingRun.id,
						source: "kernelRuntime.retryRun",
					},
				}),
			},
		});
	}

	// Emit the assistant message event and run-terminal event, same pattern as
	// enqueueMessage's delegation path.
	const actualChildRunId = childResult.childRunId ?? predictedChildRunId;
	const dispatchFailed = childResult.status === "failed";
	const assistantContent = dispatchFailed
		? `Retry dispatch failed: ${childResult.error ?? "unknown error"}`
		: "Retry work order dispatched to the target tedi — progress will stream into this work card.";
	await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: "message.completed",
		conversationId: existingRun.conversationId,
		runId: newRunId,
		messageId: assistantMessageId,
		delegatedTediId,
		childRunId: actualChildRunId,
		payload: {
			role: "assistant",
			content: assistantContent,
			channel: "home",
			metadata: {
				homeSubject: true,
				delegatedTediId,
				childRunId: actualChildRunId,
				childConversationId: childResult.childConversationId ?? null,
				delegationError: childResult.error ?? null,
				delegationWorkOrder,
				retriedFromRunId: existingRun.id,
			},
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: childResult.childConversationId,
			delegationStatus: childResult.status,
			delegationError: childResult.error,
		},
		createdAt: assistantAt,
	});
	await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: dispatchFailed ? "run.failed" : "run.completed",
		conversationId: existingRun.conversationId,
		runId: newRunId,
		messageId: assistantMessageId,
		delegatedTediId,
		childRunId: actualChildRunId,
		payload: {
			status: dispatchFailed ? "failed" : "queued",
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			childRunId: actualChildRunId,
			childConversationId: childResult.childConversationId ?? null,
			retriedFromRunId: existingRun.id,
			delegationWorkOrder,
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: childResult.childConversationId,
			delegationStatus: childResult.status,
		},
		createdAt: completedAt,
	});

	// Audit trail.
	// Carry the original run's kernelRoute into the audit event so
	// home-reflection-producer can mine the kernel's routing rationale into
	// delegation-decision facts. Fail-soft: absent → null (producer skips the
	// "because:" clause and emits the bare fact text, zero regression).
	const retryKernelRoute = existingMetadata.kernelRoute ?? null;
	const actor = auditActor(context);
	await insertAuditEvent(context.db, {
		organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: "kernel.run.retried",
		resourceType: "kernel_run",
		resourceId: newRunId,
		metadata: toJsonRecord({
			...actor.actorMetadata,
			source: "kernelRuntime.retryRun",
			conversationId: existingRun.conversationId,
			retriedFromRunId: existingRun.id,
			delegatedTediId,
			childRunId: actualChildRunId,
			dispatchStatus: childResult.status,
			...(workItemId
				? {
						workItemId,
					}
				: {}),
			kernelRoute: retryKernelRoute,
		}),
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	});

	// Settle the durable submission ledger for the failed-dispatch case.
	if (dispatchFailed) {
		const settleRetry = settleKernelSubmission(context.db, {
			runId: newRunId,
			organizationId,
			conversationId: existingRun.conversationId,
			outcome: "failed",
		}).catch(() => {});
		if (context.waitUntil) {
			context.waitUntil(settleRetry);
		} else {
			await settleRetry;
		}
	}
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: newRunId,
		organizationId,
	});
	if (!updatedRun) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Retry run row not found after insert",
		);
	}
	return {
		run: normalizeHomeRunRecord(updatedRun),
		newRunId,
	};
}
