import { requireDelegatedChildTerminalReceipt } from "../kernel/delegation-recovery";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { ExecutionRequirementSchema } from "@tedix/api-contract/schemas/execution-evidence";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { KERNEL_DELEGATE_ENQUEUE_BUDGET_MS } from "../kernel/delegation-work-item";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { auditActor } from "../../audit-helpers";
import {
	errorMessage,
	nonNullRecord,
	nowIso,
	numberFromPayload,
	predictAgentRunId,
	stringFromPayload,
	withTimeout,
} from "../kernel/runtime-shared";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { getWorkAttemptRepositoryAdmission } from "@tedix/db/queries/work-items/attempt-repository";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { recordHomeDelegationDispatchFailure } from "../kernel/run-store-dispatch-failure";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { insertWorkItemCommentIfAbsent } from "@tedix/db/queries/kernel-runtime-support";
import {
	renderDelegationWorkOrderMessage,
	withOriginalDelegationRequest,
} from "../kernel/delegation-work-order";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	MAX_DELEGATION_RETRIES,
	delegationSessionKeyForDispatch,
	kernelDelegateRunner,
} from "./delegation-runners";
import {
	admitWorkAttempt,
	startWorkItemAttempt,
	WORK_ATTEMPT_LEASE_TTL_MS,
} from "../work-items/attempt-admission";
import { readKernelUserMessageContent } from "./run-reads-streams";
import { internalDelegationContext } from "./delegation-context";

export function delegationRetryState(
	workItemMetadata: unknown,
	attempts: Array<{ metadata: unknown }>,
): { latestAttemptMetadata: Record<string, unknown>; retryCount: number } {
	const itemMetadata = nonNullRecord(workItemMetadata) ?? {};
	const latestAttemptMetadata = nonNullRecord(attempts[0]?.metadata) ?? {};
	return {
		latestAttemptMetadata,
		retryCount: Math.max(
			numberFromPayload(itemMetadata.retryCount) ?? 0,
			...attempts.map(
				(attempt) =>
					numberFromPayload(nonNullRecord(attempt.metadata)?.retryCount) ?? 0,
			),
		),
	};
}

export function recoverableDelegationWorkOrder(
	homeRunMetadata: unknown,
): Record<string, unknown> | null {
	const metadata = nonNullRecord(homeRunMetadata) ?? {};
	const direct = nonNullRecord(metadata.delegationWorkOrder);
	if (direct) return direct;
	return (
		nonNullRecord(nonNullRecord(metadata.homeDelegation)?.workOrder) ?? null
	);
}

export async function resolveDelegationRecoveryBinding(
	context: BaseContext,
	input: { organizationId: string; workItemId: string },
) {
	const { organizationId, workItemId } = input;
	const workItem = await getWorkItemById(context.db, workItemId);
	if (
		!workItem ||
		workItem.id !== workItemId ||
		workItem.orgId !== organizationId
	)
		throw createError(
			ErrorCodes.NOT_FOUND,
			`Work item ${workItemId} not found`,
		);
	if (workItem.disposition !== "accepted")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Work item ${workItemId} is "${workItem.disposition}" — only accepted delegations can be retried`,
		);
	const metadata = nonNullRecord(workItem.metadata) ?? {};
	const attempts = await listWorkItemAttempts(context.db, {
		orgId: organizationId,
		workItemId,
	});
	const canonicalReuse =
		workItem.sourceSessionKey == null && metadata.homeRunId == null;
	let homeRunId =
		typeof metadata.homeRunId === "string" ? metadata.homeRunId : null;
	let previousTediId =
		(workItem.accountableOwnerType === "tedi"
			? workItem.accountableOwnerId
			: null) ??
		(typeof metadata.delegatedTediId === "string"
			? metadata.delegatedTediId
			: null);
	let admission: Awaited<ReturnType<typeof getWorkAttemptRepositoryAdmission>> =
		null;
	const latest = attempts.data[0];
	if (canonicalReuse) {
		const proof = nonNullRecord(latest?.metadata) ?? {};
		if (
			!latest ||
			latest.orgId !== organizationId ||
			latest.workItemId !== workItemId ||
			latest.executorType !== "tedi" ||
			!latest.executorId ||
			!["failed", "finished"].includes(latest.runtimeState) ||
			latest.outcome !== "failed" ||
			!latest.finishedAt ||
			proof.canonicalWorkItemReuse !== true ||
			!(
				proof.source === "kernelRuntime.directDelegation" ||
				(proof.source === "kernelRuntime.retryDelegation" &&
					proof.recovery === true)
			) ||
			typeof proof.homeRunId !== "string" ||
			!proof.homeRunId ||
			!latest.runId ||
			proof.childRunId !== latest.runId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Work has no current canonical failed delegation binding",
			);
		admission = await getWorkAttemptRepositoryAdmission(context.db, latest);
		if (
			!admission ||
			admission.workItemVersion !== workItem.version ||
			admission.admissionSpecRevision !== workItem.admissionSpecRevision
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Canonical delegation admission no longer matches the current Work specification",
			);
		homeRunId = proof.homeRunId;
		previousTediId = latest.executorId;
	}
	if (!homeRunId)
		throw createError(
			ErrorCodes.NOT_FOUND,
			`Work item ${workItemId} has no linked Home run to recover`,
		);
	const homeRun = await getKernelRuntimeRun(context.db, {
		id: homeRunId,
		organizationId,
	});
	if (!homeRun || homeRun.organizationId !== organizationId)
		throw createError(
			ErrorCodes.NOT_FOUND,
			`Linked Home run ${homeRunId} not found`,
		);
	const homeWorkStamps = [homeRun.metadata, homeRun.runtimeMetadata].flatMap(
		(value) => {
			const metadata = nonNullRecord(value);
			return metadata && Object.hasOwn(metadata, "workItemId")
				? [metadata.workItemId]
				: [];
		},
	);
	if (
		canonicalReuse &&
		(homeRun.id !== homeRunId ||
			homeRun.childRunId !== latest!.runId ||
			homeRun.delegatedTediId !== latest!.executorId ||
			homeWorkStamps.length === 0 ||
			homeWorkStamps.some((stamp) => stamp !== workItemId) ||
			!homeRun.conversationId)
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Canonical delegation does not match this Work and Home child",
		);
	return {
		workItem,
		attempts,
		homeRun,
		canonicalReuse,
		previousTediId,
		snapshot: canonicalReuse
			? JSON.stringify({
					workItem,
					attempts: attempts.data,
					homeRun,
					admission,
				})
			: null,
	};
}

type DelegationRecoveryBinding = Awaited<
	ReturnType<typeof resolveDelegationRecoveryBinding>
>;

export /**
 * BOUNDED RECOVERY PRIMITIVE: re-dispatch a failed delegation attempt for the
 * same target tedi with the SAME work order, deterministically and at most
 * MAX_DELEGATION_RETRIES times. This is the operator-gated counterpart to
 * Step 1's `disposeDelegationWorkItem`, which only WRITES machine-recoverable
 * hints onto the settled attempt; it never auto-fires. The reconcile loop never calls
 * this either — the single caller is the operator `retry_delegation` handler.
 *
 * Deliberate divergences from `retryKernelRunCore`:
 * - REUSES the `kernelDelegateRunner` seam DIRECTLY to mint a runnable child run
 *   (NOT `enqueueMessage`, which re-enters the kernel router and may re-plan /
 *   re-route — non-deterministic for a deterministic recovery).
 * - DETERMINISTIC child-run id keyed off (workItemId, retryCount) — NOT a fresh
 *   UUID — so a double call dedupes instead of double-dispatching.
 * - Re-points the SAME Home run row (not a new one) to the new child and stamps
 *   `metadata.workItemId` so the existing reconcile loop disposes the retry's
 *   outcome through `disposeDelegationWorkItem` again.
 *
 * Idempotency has two layers: (1) the ATTEMPT LATCH — admitting a new attempt
 * only succeeds for the first caller; a racing/repeat caller resumes the active
 * attempt and returns the current run as a
 * no-op WITHOUT dispatching. (2) the deterministic child-run id passed as the
 * dispatch idempotency key dedupes the turn at the tedi runtime. Fail-closed:
 * not-blocked / not-retryable / ceiling / missing linked run all reject, and a
 * dispatch failure releases the latch back to 'blocked'.
 */
async function retryDelegationWorkItem(
	context: BaseContext,
	input: {
		organizationId: string;
		workItemId: string;
		recoveryBinding?: DelegationRecoveryBinding;
		/**
		 * Re-route: dispatch the same work order to this tedi instead of the one
		 * that held the attempt. Home passes it when the first tedi reported a
		 * blocker (missing repository or capability) that another tedi can cover.
		 */
		targetTediId?: string;
		/** Who asked for the recovery; stamped on the dispatch and the audit row. */
		trigger?: "operator-recovery" | "home-blocker-recovery";
	},
): Promise<{
	run: HomeRun;
	childRunId: string;
	retryCount: number;
}> {
	const { organizationId, workItemId } = input;

	const binding = await resolveDelegationRecoveryBinding(context, input);
	if (
		input.recoveryBinding &&
		input.recoveryBinding.snapshot !== binding.snapshot
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Delegation recovery binding changed after authorization",
		);
	const { workItem, attempts, homeRun, previousTediId } = binding;
	const metadata = nonNullRecord(workItem.metadata) ?? {};
	if (binding.canonicalReuse)
		await ensureHomeConversationAccess(context, {
			organizationId,
			conversationId: homeRun.conversationId,
			required: "edit",
		});
	const { latestAttemptMetadata, retryCount } = delegationRetryState(
		metadata,
		attempts.data,
	);
	if (
		latestAttemptMetadata.retryable === false ||
		metadata.retryable === false
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Work item ${workItemId} is marked not-retryable and cannot be re-dispatched`,
		);
	}

	// (2) Ceiling: at most MAX_DELEGATION_RETRIES recovery dispatches. The
	// terminal rung does NOT re-dispatch; it writes a durable human-escalation
	// event-linked comment onto the Work Item so the exhausted item surfaces for
	// a human, then rejects.
	if (retryCount >= MAX_DELEGATION_RETRIES) {
		try {
			await insertWorkItemCommentIfAbsent(context.db, {
				id: `${workItemId}:escalation:ceiling`,
				workItemId,
				orgId: organizationId,
				authorType: "system",
				authorId: workItem.accountableOwnerId ?? null,
				body: "Repeated tries did not finish this task. Please review what went wrong before trying again.",
				metadata: toJsonRecord({
					escalation: "operator",
					failureReason:
						latestAttemptMetadata.failureReason ??
						metadata.failureReason ??
						null,
					recoveryHints:
						latestAttemptMetadata.recoveryHints ?? metadata.recoveryHints ?? [],
					retryCount,
					retryCeiling: MAX_DELEGATION_RETRIES,
					source: "kernelRuntime.retryDelegation",
				}),
				createdAt: nowIso(),
			});
		} catch (escalationError) {
			console.warn(
				"[kernelRuntime] retryDelegation ceiling escalation comment failed",
				{
					workItemId,
					error: errorMessage(escalationError),
				},
			);
		}
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Repeated tries did not finish this task. Please review what went wrong before trying again.",
		);
	}
	const nextRetryCount = retryCount + 1;

	// (3) Resolve target tedi + the linked Home run (source of the work order).
	if (
		binding.canonicalReuse &&
		input.targetTediId &&
		input.targetTediId !== previousTediId
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Canonical reused Work recovery cannot retarget its Home executor",
		);
	const delegatedTediId = input.targetTediId ?? previousTediId;
	const trigger = input.trigger ?? "operator-recovery";
	if (!delegatedTediId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Work item ${workItemId} cannot be retried: no delegated tedi to re-dispatch to`,
		);
	const homeRunId = homeRun.id;
	await requireDelegatedChildTerminalReceipt(context, {
		organizationId,
		delegatedTediId: previousTediId ?? delegatedTediId,
		childRunId: homeRun.childRunId,
	});
	const homeRunMetadata = nonNullRecord(homeRun.metadata) ?? {};
	const storedWorkOrder = recoverableDelegationWorkOrder(homeRunMetadata);
	const originalRequest = await readKernelUserMessageContent(context, {
		conversationId: homeRun.conversationId,
		organizationId,
		runId: homeRunId,
	});
	if (!originalRequest) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home run ${homeRunId} cannot be retried: its original request is unavailable`,
		);
	}
	const delegationWorkOrder = withOriginalDelegationRequest(
		storedWorkOrder,
		originalRequest,
	);
	const recoveryExecutionRequirement = ExecutionRequirementSchema.safeParse(
		delegationWorkOrder.executionRequirement,
	);
	if (!recoveryExecutionRequirement.success) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home run ${homeRunId} cannot be retried: its delegation work order has no valid execution requirement`,
		);
	}

	// (4) Deterministic ids keyed off (workItemId, nextRetryCount) — NOT a UUID.
	const childClientRequestId = `${workItemId}:retry:${nextRetryCount}`;
	const predictedChildRunId = predictAgentRunId({
		clientRequestId: childClientRequestId,
		tediId: delegatedTediId,
	});
	const dispatchedAt = nowIso();

	// (5) IDEMPOTENCY LATCH: admit one fenced retry attempt. A racing/repeat
	// caller resumes the active attempt without double-dispatching.
	if (binding.canonicalReuse)
		await ensureHomeConversationAccess(context, {
			organizationId,
			conversationId: homeRun.conversationId,
			required: "edit",
		});
	const fresh = await resolveDelegationRecoveryBinding(context, input);
	if (fresh.snapshot !== binding.snapshot)
		throw createError(
			ErrorCodes.CONFLICT,
			"Delegation recovery binding changed before admission",
		);
	const admission = await admitWorkAttempt(context.db, {
		workItem: workItem,
		executor: { type: "tedi", id: delegatedTediId },
		leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
		now: dispatchedAt,
	});
	const attemptAdmission = await startWorkItemAttempt(context, {
		workItemId,
		orgId: organizationId,
		admissionId: admission.id,
		admission,
		executor: { type: "tedi", id: delegatedTediId },
		runId: predictedChildRunId,
		startedAt: dispatchedAt,
		expiresAt: admission.expiresAt,
		metadata: {
			retryCount: nextRetryCount,
			recovery: true,
			trigger,
			...(binding.canonicalReuse
				? {
						source: "kernelRuntime.retryDelegation",
						homeRunId,
						childRunId: predictedChildRunId,
						canonicalWorkItemReuse: true,
					}
				: {}),
		},
		// Operator recovery retries the same admitted WorkSpec. Dependency state is
		// already represented by the original admission decision.
	});

	// Persist the admitted identity before dispatch can outlive this request.
	// Readers must follow the new child even if its acknowledgement never returns.
	const recoveryMetadata: Record<string, unknown> = {
		...homeRunMetadata,
		delegationWorkOrder,
	};
	for (const key of [
		"childRunStatus",
		"childRunEventCount",
		"childRunLatestEventAt",
		"childRunLatestEventKind",
		"childRunLatestActivityLabel",
		"childRunPreview",
		"childRunTerminalAt",
		"childRunTerminalEventKind",
		"childRunStopReason",
		"childRunStopDetail",
		"childTaskOutcome",
		"kernelWorkflowInspect",
		"delegationProof",
		"progress",
	])
		delete recoveryMetadata[key];
	// A run a person started with a tedi they picked is retried inside that
	// conversation's tedi session, with the person's message as written.
	const personMessage =
		homeRunMetadata.pickedByPerson === true ? originalRequest : null;
	const pickedByPerson = personMessage !== null;
	const recoveryConversationId = await delegationSessionKeyForDispatch({
		childRunId: childClientRequestId,
		pickedByPerson,
		homeConversationId: homeRun.conversationId,
	});
	const recoveryDispatch = {
		previousChildRunId: homeRun.childRunId,
		previousChildConversationId: homeRun.childConversationId,
		childRunId: predictedChildRunId,
		dispatchedAt,
		retryCount: nextRetryCount,
		source: "kernelRuntime.retryDelegation",
		trigger,
		...(previousTediId && previousTediId !== delegatedTediId
			? { reroutedFromTediId: previousTediId }
			: {}),
	};
	await updateKernelRuntimeRunForOrg(context.db, {
		id: homeRunId,
		organizationId,
		patch: {
			status: "queued",
			delegatedTediId,
			childRunId: predictedChildRunId,
			childConversationId: recoveryConversationId,
			progressValue: 24,
			progressLabel: "Dispatching",
			progressDetail: "Recovery admitted; awaiting dispatch acknowledgement",
			latestEventKind: "submission.admitted",
			latestEventAt: dispatchedAt,
			preview: "Recovery admitted; dispatch acknowledgement is pending.",
			completedAt: null,
			startedAt: dispatchedAt,
			updatedAt: dispatchedAt,
			runtimeMetadata: {
				...nonNullRecord(homeRun.runtimeMetadata),
				childRunId: predictedChildRunId,
				childConversationId: recoveryConversationId,
			},
			metadata: {
				...recoveryMetadata,
				childRunId: predictedChildRunId,
				childConversationId: recoveryConversationId,
				delegatedTediId,
				workItemId,
				retryCount: nextRetryCount,
				delegationStatus: "queued",
				homeRecoveryDispatch: recoveryDispatch,
			},
		},
	});

	// (6) REDISPATCH via the kernelDelegateRunner seam (mints a runnable child run
	// on the target tedi; same shape as retryKernelRunCore / respondApproval).
	const internalContext = internalDelegationContext(context, organizationId);
	const childResult = await withTimeout(
		kernelDelegateRunner({
			context: internalContext,
			childRunId: childClientRequestId,
			content:
				personMessage ??
				renderDelegationWorkOrderMessage({
					fallbackContent: workItem.description ?? "",
					fallbackWorkOrderId: `work-order:${workItemId}`,
					label: "RECOVERY",
					workOrder: delegationWorkOrder,
				}),
			delegateToTediId: delegatedTediId,
			pickedByPerson,
			chatModelRef: stringFromPayload(homeRunMetadata.modelRef),
			metadata: {
				source: "kernelRuntime.retryDelegation",
				...(pickedByPerson
					? {
							homeConversationId: homeRun.conversationId,
							homeMessageId: homeRun.inputMessageId ?? `${homeRunId}:input`,
						}
					: {}),
				homeRunId,
				workItemId,
				retryCount: nextRetryCount,
				dispatchTrigger: trigger,
				executionSurface: recoveryExecutionRequirement.data.surface,
				delegationWorkOrder,
				...(nonNullRecord(homeRun.runtimeMetadata)?.requiredProofKind === "code"
					? { requiredProofKind: "code" }
					: {}),
			},
		}),
		KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
		"Home delegation recovery dispatch",
	).catch((error) => ({
		childRunId: predictedChildRunId,
		childConversationId: undefined,
		error: errorMessage(error),
		status: "failed" as const,
		reason: undefined,
	}));

	// (7) Settle: on failure record the dispatch failure + release the latch back
	// to 'blocked' (the item stays recoverable); on success re-point the SAME Home
	// run row to the new child and advance the Work Item retry state.
	if (childResult.status === "failed") {
		await recordHomeDelegationDispatchFailure(context, {
			childConversationId: childResult.childConversationId,
			childRunId: childResult.childRunId,
			conversationId: homeRun.conversationId,
			delegatedTediId,
			error: childResult.error ?? "Delegation recovery dispatch failed",
			existingMetadata: recoveryMetadata,
			organizationId,
			reason: childResult.reason ?? "dispatch_failed",
			runId: homeRunId,
		});
		// Settle the admitted retry attempt as failed. The attempt id is the exact
		// fence, so a concurrent or stale retry cannot mutate another execution.
		await settleWorkItemAttempt(context.db, {
			workItemId,
			orgId: organizationId,
			attemptId: attemptAdmission.attempt.id,
			executor: { type: "tedi", id: delegatedTediId },
			outcome: "failed",
			summary: "Delegation recovery dispatch failed",
			settledAt: dispatchedAt,
			metadata: {
				...metadata,
				retryCount: nextRetryCount,
			},
		});
	} else {
		await updateKernelRuntimeRunForOrg(context.db, {
			id: homeRunId,
			organizationId,
			patch: {
				status: "queued",
				delegatedTediId,
				childRunId: childResult.childRunId,
				childConversationId: childResult.childConversationId ?? null,
				progressValue: 24,
				progressLabel: "Dispatched",
				progressDetail: "Recovery work order delivered to the target tedi",
				latestEventKind: "run.started",
				latestEventAt: dispatchedAt,
				preview:
					"Recovery dispatched to the target tedi; progress will stream into this work card.",
				completedAt: null,
				startedAt: dispatchedAt,
				updatedAt: dispatchedAt,
				runtimeMetadata: {
					...nonNullRecord(homeRun.runtimeMetadata),
					childRunId: childResult.childRunId,
					childConversationId: childResult.childConversationId ?? null,
				},
				metadata: {
					...recoveryMetadata,
					childRunId: childResult.childRunId,
					childConversationId: childResult.childConversationId ?? null,
					delegatedTediId,
					workItemId,
					retryCount: nextRetryCount,
					delegationStatus: "queued",
					homeRecoveryDispatch: {
						...recoveryDispatch,
						childRunId: childResult.childRunId,
					},
				},
			},
		});
	}

	// (8) Audit trail.
	const actor = auditActor(context);
	await insertAuditEvent(context.db, {
		organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: "kernel.delegation.retried",
		resourceType: "work_item",
		resourceId: workItemId,
		metadata: toJsonRecord({
			...actor.actorMetadata,
			source: "kernelRuntime.retryDelegation",
			workItemId,
			homeRunId,
			delegatedTediId,
			childRunId: childResult.childRunId,
			retryCount: nextRetryCount,
			dispatchStatus: childResult.status,
			trigger,
			...(previousTediId && previousTediId !== delegatedTediId
				? { reroutedFromTediId: previousTediId }
				: {}),
		}),
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	});
	const updatedHomeRun = await getKernelRuntimeRun(context.db, {
		id: homeRunId,
		organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedHomeRun ?? homeRun),
		childRunId: childResult.childRunId,
		retryCount: nextRetryCount,
	};
}

// Cancel an active Home run: mark canceled + emit run.canceled, and CASCADE the
// stop to a live delegated child via the canonical child-stop RPC so the running
// worker actually halts (fail-safe — a child-side failure never blocks the
// parent cancel). Persists through the package-level kernel runtime query boundary.
