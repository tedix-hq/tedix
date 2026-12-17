import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { admitPersonalRequest } from "../../../services/personal-request-authority";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { callerCanReadWorkItems } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { resolveApprovalTtlHours } from "@tedix/api-contract/utils/kernel-write-approval";
import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import { KERNEL_DELEGATE_ENQUEUE_BUDGET_MS } from "../kernel/delegation-work-item";
import { directDelegationDispatchContent } from "../kernel/delegation-dispatch-staleness";
import { persistKernelTurnStart } from "../kernel/run-store";
import { KERNEL_RUNTIME_BACKEND } from "../kernel/kernel-event-rows";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { recordHomeDelegationDispatchFailure } from "../kernel/run-store-dispatch-failure";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { recordDetachedKernelFailure } from "../kernel/detached-turn-failure";
import {
	type KernelTurnWorkResult,
	runKernelTurnWork,
} from "../kernel/turn-work";
import type { KernelTurnWorkInput } from "../kernel/turn-work-context";
import { ensureWorkstationAttachApprovalRequest } from "../kernel/workstation-attach";
import {
	errorMessage,
	homeRunProgress,
	nowIso,
	offsetIso,
	predictAgentRunId,
	withTimeout,
} from "../kernel/runtime-shared";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import type { claimKernelExecutionPolicy } from "../../../kernel/runtime-submission-bridge";
import { kernelPlanAssistantContent } from "../kernel/plan-dispatch";
import { verificationRequirementLines } from "../kernel/delegated-stop";
import {
	EXPLICIT_DELEGATION_ACK,
	homeNarrationMetadata,
} from "../kernel/home-narration";
import {
	type KernelDelegateRunnerOutput,
	kernelDelegateRunner,
} from "./delegation-runners";
import { remainingKernelTurnBudgetMs } from "./operator-commands";
import { ensureKernelHarnessStampOnResult } from "./kernel-harness-stamp";
import { buildKernelTurnWorkDeps } from "./turn-delegation";
import { runWorkstationWorkOrderDispatch } from "./workstation-dispatch";
import type { BaseContext } from "../../context";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import type {
	MessageScope,
	ParsedHomeMessageInput,
	PreparedHomeMessage,
} from "./message-input-checks";
import type { MessageTargetRouting } from "./message-target-routing";
import type { MessageGovernance } from "./message-governance";
import type { MessageDirectDelegation } from "./message-direct-delegation";
import { settleMessageRun } from "./message-settlement";

export async function persistAndDispatchMessageRun(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{
		scope,
		routing,
		message,
		governance,
		delegation,
		claimedSubmission,
		enqueueStartedAtMs,
	}: {
		scope: MessageScope;
		routing: MessageTargetRouting;
		message: PreparedHomeMessage;
		governance: MessageGovernance;
		delegation: MessageDirectDelegation;
		claimedSubmission: Awaited<ReturnType<typeof claimKernelExecutionPolicy>>;
		enqueueStartedAtMs: number;
	},
): Promise<EnqueueHomeMessageOutput> {
	const {
		organizationId,
		conversationId,
		runId,
		kernelRequestId,
		createdAt,
		assistantAt,
		completedAt,
	} = scope;
	const {
		delegateTarget,
		chatModelRef,
		tediChatModelRef,
		isolateDelegation,
		workstationAttach,
		pickedByPerson,
		userMessageId,
		assistantMessageId,
		delegateClientRequestId,
		childRunId,
		approvalRequestId,
	} = routing;
	const {
		metadata,
		startOfferedWorkflow,
		turnContent,
		attachments,
		turnMetadata,
		kernelCorrection,
	} = message;
	const {
		homePlan,
		governancePolicy,
		sessionWriteAllowlist,
		priorCauseRead,
		kernelEligible,
		dispatchPolicy,
		autoApprovedAttach,
		workstationDispatchNow,
		workstationChildRunId,
		directExecutionRequirement,
	} = governance;
	const {
		isAgentRunEndedNotice,
		delegationWorkItemId,
		runtimeMetadata,
		delegationWorkOrder,
		initialRunStatus,
		directedKernelRoute,
	} = delegation;
	// Shared run-row metadata; `kernelRoute`/`kernelEvidence` are added at the
	// use sites (null at insert time, kernel results in the completion
	// patch).
	const promptTokenBudget = metadata.promptTokenBudget;
	const rankingBudgetMs = metadata.rankingBudgetMs;
	await admitPersonalRequest(context, {
		organizationId,
		runId,
		conversationId,
		createdAt,
	});
	const runRowMetadata = {
		source: "kernelRuntime.enqueueMessage",
		...(kernelRequestId ? { kernelRequestId } : {}),
		...(typeof promptTokenBudget === "number" &&
		Number.isFinite(promptTokenBudget)
			? { promptTokenBudget }
			: {}),
		...(typeof rankingBudgetMs === "number" && Number.isFinite(rankingBudgetMs)
			? { rankingBudgetMs }
			: {}),
		contentLength: turnContent.length,
		attachmentCount: attachments?.length ?? 0,
		idempotencyKey: runId,
		executionPolicy: input.executionPolicy,
		approvalRequestId,
		childConversationId: isolateDelegation ? "agent:main:main" : null,
		childRunId,
		...(pickedByPerson ? { pickedByPerson } : {}),
		// The model the picked tedi answers on; a retry reads it from here.
		...(pickedByPerson && tediChatModelRef
			? { modelRef: tediChatModelRef }
			: {}),
		...(delegationWorkItemId
			? {
					workItemId: delegationWorkItemId,
				}
			: {}),
		delegatedTediId: input.delegateToTediId ?? null,
		delegationWorkOrder,
		homePlan,
		homeDispatchPolicy: dispatchPolicy,
		...(kernelCorrection
			? {
					kernelCorrection,
				}
			: {}),
		// Re-drive stamp: the request-context input needed to RE-RUN this
		// routing turn if the org KernelDO is evicted before it routes (the
		// inline turn is wrap-or-lose). reconcileStaleSubmissions →
		// decideKernelRedrive reads this to re-schedule runPlannerStep for a
		// provably pre-side-effect crash. EXCLUDES runRowMetadata itself (no
		// recursion); runRowMetadata is reconstructed from the row at re-drive.
		redriveInput: {
			startOfferedWorkflow,
			executionPolicy: input.executionPolicy,
			attachments,
			organizationId,
			conversationId,
			runId,
			userMessageId,
			assistantMessageId,
			content: turnContent,
			...(chatModelRef ? { modelRef: chatModelRef } : {}),
			descopeUserId: context.descopeUserId ?? context.user?.sub,
			...(context.externalAgentPrincipalId
				? { externalAgentPrincipalId: context.externalAgentPrincipalId }
				: {}),
			createdAt,
			assistantAt,
			completedAt,
			approvalRequestId,
			delegationWorkOrder,
			homePlan,
			runtimeMetadata,
			governancePolicy,
			sessionWriteAllowlist,
		},
	};
	{
		if (!priorCauseRead.ok) throw priorCauseRead.error;
		const priorCause = priorCauseRead.value;
		// `message.received`, its cause-bound `run.started`, the run row and
		// the conversation-index bump land in ONE D1 batch; the submission
		// ledger admit reuses the claim above. Event order and ids are the
		// ones the former sequential inserts produced.
		const opened = await persistKernelTurnStart(context, {
			priorCause,
			submission: claimedSubmission,
			events: [
				{
					organizationId,
					kind: "message.received",
					conversationId,
					runId,
					messageId: userMessageId,
					delegatedTediId: input.delegateToTediId,
					childRunId: childRunId ?? undefined,
					payload: {
						role: "user",
						content: turnContent,
						attachments,
						channel: "home",
						metadata: turnMetadata,
					},
					runtimeMetadata,
					createdAt,
				},
				{
					organizationId,
					kind: "run.started",
					conversationId,
					runId,
					messageId: userMessageId,
					delegatedTediId: input.delegateToTediId,
					childRunId: childRunId ?? undefined,
					payload: {
						status: workstationAttach
							? autoApprovedAttach
								? "queued"
								: "requires_approval"
							: input.delegateToTediId
								? "queued"
								: "needs_delegation",
						inputMessageId: userMessageId,
					},
					runtimeMetadata,
					createdAt,
				},
			],
			run: {
				id: runId,
				organizationId,
				conversationId,
				status: initialRunStatus,
				inputMessageId: userMessageId,
				outputMessageId: assistantMessageId,
				delegatedTediId: input.delegateToTediId,
				childRunId: childRunId ?? undefined,
				childConversationId: isolateDelegation ? "agent:main:main" : null,
				progress: homeRunProgress({
					eventCount: 0,
					status: initialRunStatus,
				}),
				metadata: {
					...runRowMetadata,
					kernelRoute: directedKernelRoute,
					kernelEvidence: null,
				},
				runtimeMetadata,
				startedAt: createdAt,
				completedAt:
					input.delegateToTediId || workstationAttach || kernelEligible
						? null
						: completedAt,
				createdAt,
				updatedAt:
					input.delegateToTediId || workstationAttach || kernelEligible
						? createdAt
						: completedAt,
			},
		});
		// Routing retries share a run key. Only the first durable receipt may
		// schedule inference; a simultaneous tap observes the same run.
		if (
			typeof input.metadata?.retriedFromRunId === "string" &&
			!opened.inserted
		) {
			const existing = await getKernelRuntimeRun(context.db, {
				id: runId,
				organizationId,
			});
			if (!existing)
				throw createError(
					ErrorCodes.CONFLICT,
					"Retry run is not available yet",
				);
			const run = normalizeHomeRunRecord(existing);
			return {
				idempotencyKey: runId,
				conversationId,
				status:
					run.status === "running"
						? ("queued" as const)
						: run.status === "canceled"
							? ("failed" as const)
							: run.status,
				run,
			};
		}
		if (kernelCorrection) {
			await insertKernelRuntimeEvent(context, {
				id: homeRuntimeEventId({
					organizationId,
					kind: "decision.recorded",
					conversationId,
					runId,
					suffix: "kernel-route-correction",
				}),
				organizationId,
				kind: "decision.recorded",
				conversationId,
				runId,
				payload: kernelCorrection,
				runtimeMetadata: {
					source: "kernelRuntime.enqueueMessage",
					signal: "kernel.route_corrected",
					priorRunId: kernelCorrection.priorRunId,
					priorRunFound: kernelCorrection.priorRunFound,
				},
				createdAt,
			});
		}
		if (
			workstationAttach &&
			input.delegateToTediId &&
			approvalRequestId &&
			delegationWorkOrder
		) {
			await ensureWorkstationAttachApprovalRequest(context, {
				approvalRequestId,
				content: turnContent,
				conversationId,
				createdAt,
				delegateToTediId: input.delegateToTediId,
				organizationId,
				runId,
				workOrder: delegationWorkOrder,
				ttlHours: resolveApprovalTtlHours(governancePolicy),
			});
			if (autoApprovedAttach) {
				// Policy auto-approval: the approval ROW is still created above
				// (full audit trail), then resolved by the dispatch policy instead
				// of a human click. Only updates while status="pending", so an
				// already-resolved (idempotent re-enqueue) approval is untouched.
				await resolveApprovalRequest(context.db, approvalRequestId, {
					status: "approved",
					resolvedBy: "home-dispatch-policy",
					resolution: `auto-approved (low risk): ${dispatchPolicy?.reasons.join("; ") ?? "policy conditions met"}`,
				});
			}
		}
	}

	// ── Certified workstation adapter dispatch for the policy
	// auto-approved attachment (low-risk classification).
	// Mirrors the isolate delegate-dispatch pattern below: background via
	// waitUntil when available (the receipt stays fast and a disconnecting
	// caller cannot cancel delivery), else await. Failure is recorded by
	// the dispatch module through the shared dispatch-failure path; success
	// stamps childRunId + runtimeMetadata.dispatch="workstation-dispatched"
	// so run-set reconciliation supervises the child to completion.
	if (workstationDispatchNow && input.delegateToTediId && delegationWorkOrder) {
		const dispatchWork = runWorkstationWorkOrderDispatch(context, {
			content: turnContent,
			conversationId,
			delegateToTediId: input.delegateToTediId,
			existingMetadata: {
				...runRowMetadata,
				kernelRoute: directedKernelRoute,
				kernelEvidence: null,
			},
			existingRuntimeMetadata: runtimeMetadata,
			organizationId,
			runId,
			trigger: "policy-auto-approval",
			userMessageId,
			workItemId: delegationWorkItemId,
			workOrder: delegationWorkOrder,
		})
			.then(async (result) => {
				if (governancePolicy?.autonomy && delegationWorkItemId)
					await recordDelegationFyi(context.db, {
						orgId: organizationId,
						workItemId: delegationWorkItemId,
						at: nowIso(),
						fyi: {
							classId: "delegation:embodied",
							homeRunId: runId,
							childRunId: result.childRunId,
							tediId: input.delegateToTediId!,
							tediName: delegateTarget?.slug ?? "tedi",
							task: turnContent,
							outcome: result.status,
						},
					});
				return result;
			})
			.catch((error) => {
				console.warn(
					"[kernelRuntime.enqueueMessage] workstation work order dispatch failed",
					errorMessage(error),
				);
				return null;
			});
		if (context.waitUntil) {
			context.waitUntil(dispatchWork);
		} else {
			await dispatchWork;
		}
	}

	// ── Kernel path (no delegation, no plan). The route decision, direct
	// read, completion patch, and transcript events live in
	// `runKernelTurnWork` (kernel/turn-work.ts) and run in ONE of two
	// mutually exclusive execution contexts per turn:
	//
	//   1. KernelDO:
	//      the org-scoped Durable Object runs the turn in ITS OWN execution
	//      context, so a caller that disconnects mid-kernel cannot cancel
	//      the route decision or lose the turn — no waitUntil grace limit.
	//   2. Inline (DO-error fallback): the promise is BOTH awaited
	//      (fast callers still get the synchronous answer) and registered
	//      with `waitUntil` so a disconnecting caller doesn't cancel it.
	//
	// Persist-first inserts above stay HERE in both cases — the turn input
	// carries runId/message ids, so the DO never double-inserts.
	if (kernelEligible) {
		const turnInput: KernelTurnWorkInput = {
			startOfferedWorkflow,
			executionPolicy: input.executionPolicy,
			attachments,
			modelRef: chatModelRef,
			modelRefIsDefault: Boolean(chatModelRef && !input.modelRef),
			organizationId,
			conversationId,
			// The edge runs the latest deployed version; hand it to the DO so a
			// continuously-active (never-hibernating) KernelDO self-restarts onto
			// current code instead of needing a rename migration.
			callerVersionId: (
				context.env as {
					CF_VERSION_METADATA?: {
						id?: string;
					};
				}
			).CF_VERSION_METADATA?.id,
			runId,
			userMessageId,
			assistantMessageId,
			content: turnContent,
			// Preserve the authenticated actor for org context and authority
			// assembly in the pure routing pass.
			descopeUserId: context.descopeUserId ?? context.user?.sub,
			canReadWorkItems: callerCanReadWorkItems(context),
			...(context.externalAgentPrincipalId
				? { externalAgentPrincipalId: context.externalAgentPrincipalId }
				: {}),
			createdAt,
			assistantAt,
			completedAt,
			approvalRequestId,
			delegationWorkOrder,
			homePlan,
			runRowMetadata,
			runtimeMetadata,
			governancePolicy,
			sessionWriteAllowlist,
		};
		let doTurn: Promise<KernelTurnWorkResult> | null = null;
		try {
			const stub = durableObjectStubByName(
				context.env.KERNEL,
				context.env,
				organizationId,
			);
			doTurn = Promise.resolve(stub.processTurn(turnInput)).then(
				(result) => result as unknown as KernelTurnWorkResult,
			);
		} catch (error) {
			// Synchronous DO failure (binding misconfig, idFromName/get throw)
			// falls back to today's inline behavior below.
			console.warn(
				"[kernelRuntime] kernel DO turn failed — falling back to inline turn work",
				errorMessage(error),
			);
		}
		if (doTurn) {
			// Hybrid soft-deadline response contract: race the DO turn against the soft deadline
			// ONCE. The settled-union shape makes the pre/post-deadline error
			// distinction structural:
			//
			//   - "result" before the deadline → return it verbatim (fast
			//     turns unchanged).
			//   - "error" before the deadline → fall through to the inline
			//     path (today's fail-soft retry; the turn body is idempotent
			//     across the seam: deterministic event ids +
			//     onConflictDoNothing inserts + conditional running→terminal
			//     completion patch).
			//   - "deadline" → return the ack below and NEVER reach the
			//     inline path again: the DO keeps running the turn in its own
			//     execution context (live-proven detachment), so a LATE error
			//     terminalizes a still-running run without an inline re-run:
			//     the turn may have partially completed under the DO.
			//     The caller already has the run id to poll.
			type KernelTurnOutcome =
				| {
						kind: "result";
						result: KernelTurnWorkResult;
				  }
				| {
						kind: "error";
						error: unknown;
				  }
				| {
						kind: "deadline";
				  };
			const settled: Promise<KernelTurnOutcome> = doTurn.then(
				(result) => ({
					kind: "result" as const,
					result,
				}),
				(error) => ({
					kind: "error" as const,
					error,
				}),
			);
			let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
			const remainingBudgetMs = remainingKernelTurnBudgetMs(
				enqueueStartedAtMs,
				Date.now(),
			);
			const deadline = new Promise<KernelTurnOutcome>((resolve) => {
				deadlineTimer = setTimeout(
					() =>
						resolve({
							kind: "deadline",
						}),
					remainingBudgetMs,
				);
			});
			const outcome = await Promise.race([settled, deadline]);
			clearTimeout(deadlineTimer);
			// Non-blocking planner (kernel-do.ts KERNEL_ASYNC_DISPATCH_MARKER,
			// flag-gated default OFF): the async planner makes `processTurn` resolve
			// FAST with a sentinel meaning it scheduled the planner off the DO thread
			// instead of running it inline. Treat it exactly like the soft-deadline
			// ack — the run row is durable persist-first and the answer is polled via
			// task.id. The literal mirrors kernel-do's marker (kernel-do imports from
			// this file, so a value import back would be a cycle).
			const asyncDispatched =
				outcome.kind === "result" &&
				(outcome.result as Record<string, unknown>).kernelAsyncDispatched ===
					true;
			if (outcome.kind === "result" && !asyncDispatched) {
				return await ensureKernelHarnessStampOnResult(context, outcome.result);
			}
			if (outcome.kind === "deadline" || asyncDispatched) {
				// Detach ONLY on the genuine soft-deadline: the async-dispatch sentinel
				// means `doTurn` already resolved (the planner runs in the DO alarm, not
				// in this promise), so there is nothing to dangle. On a real deadline a
				// late rejection must never surface as unhandled, and `waitUntil` keeps
				// the caller context from cancelling the in-flight RPC await.
				if (outcome.kind === "deadline") {
					const dangling = doTurn.then(
						() => undefined,
						() => recordDetachedKernelFailure(context, turnInput),
					);
					if (context.waitUntil) {
						context.waitUntil(dangling);
					}
				}
				// Ack built from the persist-first data already durable above:
				// the run row was inserted with status "running" and
				// kernelRoute/kernelEvidence null — the DO patches both when the
				// turn completes. The top-level contract status enum has no
				// "running" (queued | failed | needs_delegation |
				// requires_approval), so "queued" is the closest allowed value:
				// the turn is accepted and still executing under the DO.
				// `assistantMessage` is intentionally omitted (optional in
				// EnqueueHomeMessageOutputSchema; the missing-table error paths
				// already return without it) — the kernel's answer does not
				// exist yet. Callers recover the outcome via the MCP tasks
				// extension: the task linkage keys on `run.id` (apps/mcp
				// handler.ts `_emitTaskLinkage`), so the ack MUST carry the
				// real run id.
				return {
					idempotencyKey: runId,
					conversationId,
					status: "queued" as const,
					run: {
						id: runId,
						organizationId,
						conversationId,
						status: "running",
						inputMessageId: userMessageId,
						outputMessageId: assistantMessageId,
						delegatedTediId: null,
						childRunId: null,
						runtime: {
							backend: KERNEL_RUNTIME_BACKEND,
							externalId: runId,
							metadata: runtimeMetadata,
						},
						startedAt: createdAt,
						completedAt: null,
						createdAt,
						updatedAt: createdAt,
						metadata: {
							...runRowMetadata,
							kernelRoute: null,
							kernelEvidence: null,
						},
						progress: homeRunProgress({
							eventCount: 0,
							status: "running",
						}),
					} satisfies HomeRun,
					homePlan: undefined,
					assistantMessage: undefined,
					error: undefined,
				};
			}
			// Pre-deadline DO error → today's inline fail-soft path below.
			// (Explicit `error` guard: the `result && !asyncDispatched` and
			// `deadline || asyncDispatched` returns above leave only the error case,
			// but the asyncDispatched correlation is opaque to the narrower, so guard
			// the discriminant directly.)
			if (outcome.kind === "error") {
				console.warn(
					"[kernelRuntime] kernel DO turn failed — falling back to inline turn work",
					errorMessage(outcome.error),
				);
			}
		}
		const turnWork = runKernelTurnWork(
			buildKernelTurnWorkDeps(context),
			turnInput,
		);
		if (context.waitUntil) {
			context.waitUntil(
				turnWork.then(
					() => undefined,
					() => undefined,
				),
			);
		}
		return await ensureKernelHarnessStampOnResult(context, await turnWork);
	}
	let delegatedRun: KernelDelegateRunnerOutput | null =
		isolateDelegation && input.delegateToTediId && childRunId
			? {
					childConversationId: "agent:main:main",
					childRunId,
					status: "queued",
				}
			: null;
	if (isolateDelegation && input.delegateToTediId && delegateClientRequestId) {
		const delegatedTediId = input.delegateToTediId;
		// Step 6 — agent contract: when a Work Item tracks this delegation,
		// dispatch the work-item-aware content (the tedi OWNS Work Item {id},
		// must leave durable progress + a proof-backed disposition). Otherwise
		// fall back to the raw turn content. A tedi a person picked gets the
		// message as written; its context rides in the metadata below.
		const verifyCommand = input.verifyCommand?.trim() || null;
		const delegateDispatchContent = delegationWorkItemId
			? directDelegationDispatchContent({
					content: turnContent,
					delegateToTediId: delegatedTediId,
					homeRunId: runId,
					workItemId: delegationWorkItemId,
					verifyCommand,
					pickedByPerson,
				})
			: verifyCommand
				? [
						turnContent,
						"",
						...verificationRequirementLines(verifyCommand),
					].join("\n")
				: turnContent;
		const delegateWork = withTimeout(
			kernelDelegateRunner({
				context,
				childRunId: delegateClientRequestId,
				content: delegateDispatchContent,
				delegateToTediId: delegatedTediId,
				attachments,
				// A person signed in to Tedix OS chose this tedi for this
				// message. Agents, API keys and calls through the MCP gateway
				// are not a person picking a tedi in the chat.
				pickedByPerson,
				chatModelRef: tediChatModelRef,
				conversationNotice: isAgentRunEndedNotice,
				metadata: {
					...turnMetadata,
					source: "kernelRuntime.delegate",
					homeConversationId: conversationId,
					homeRunId: runId,
					homeMessageId: userMessageId,
					...(delegationWorkItemId
						? {
								workItemId: delegationWorkItemId,
							}
						: {}),
					executionSurface: directExecutionRequirement.surface,
				},
			}),
			KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
			"Home delegated child dispatch",
		)
			.then(async (result) => {
				if (governancePolicy?.autonomy && delegationWorkItemId) {
					try {
						await recordDelegationFyi(context.db, {
							orgId: organizationId,
							workItemId: delegationWorkItemId,
							at: nowIso(),
							fyi: {
								classId: "delegation:embodied",
								homeRunId: runId,
								childRunId: result.childRunId,
								tediId: delegatedTediId,
								tediName: delegateTarget?.slug ?? "tedi",
								task: turnContent,
								outcome: result.status,
							},
						});
					} catch (error) {
						console.warn(
							"[kernelRuntime] FYI write deferred to terminal reconciliation",
							{ exception: safeExceptionTopology(error) },
						);
					}
				}
				return result;
			})
			.catch((error) => {
				console.warn(
					"[kernelRuntime.enqueueMessage] delegated child dispatch failed",
					errorMessage(error),
				);
				return {
					childRunId:
						childRunId ??
						predictAgentRunId({
							clientRequestId: delegateClientRequestId,
							tediId: delegatedTediId,
						}),
					childConversationId: undefined,
					error: errorMessage(error),
					reason: undefined,
					status: "failed" as const,
				} satisfies KernelDelegateRunnerOutput;
			})
			.then(async (result) => {
				if (result.status === "failed") {
					await recordHomeDelegationDispatchFailure(context, {
						childConversationId: result.childConversationId,
						childRunId: result.childRunId,
						conversationId,
						delegatedTediId,
						error: result.error ?? "Delegated child dispatch failed",
						organizationId,
						// Propagate runtime_unavailable so the failure is
						// distinguishable from a generic dispatch failure and callers
						// know not to re-enqueue the same unreachable target.
						reason: result.reason,
						runId,
					});
				}
				return result;
			});
		// Settle the dispatch before answering. `delegateWork` resolves when
		// the child turn is ENQUEUED (async inject), not when it finishes, so
		// this await is bounded by KERNEL_DELEGATE_ENQUEUE_BUDGET_MS — the same
		// posture as every other kernelDelegateRunner call site. Deferring it to
		// waitUntil meant an isolate eviction (a deploy rollout)
		// took the inject, the ledger seed-writes AND the failure recorder with
		// it, while the operator was told the work had been delegated.
		delegatedRun = await delegateWork;
	}
	const delegationFailed = delegatedRun?.status === "failed";
	const outputStatus = delegationFailed
		? "failed"
		: workstationAttach
			? autoApprovedAttach
				? "queued"
				: "requires_approval"
			: input.delegateToTediId
				? "queued"
				: "needs_delegation";
	const hideDispatchAck = pickedByPerson && !delegationFailed;
	const assistantContent = delegationFailed
		? `I recorded this Home turn, but delegated execution failed: ${delegatedRun?.error ?? "unknown error"}`
		: workstationAttach
			? autoApprovedAttach
				? workstationDispatchNow
					? "Low-risk workstation attachment auto-approved and dispatched to the workstation-backed tedi — progress will stream into this work card."
					: "Low-risk workstation attachment: the dispatch policy auto-approved this workstation work order (explicit delegation to a running workstation adapter). It is queued for certified dispatch."
				: "I drafted a workstation attachment work order. It is not dispatched yet; the selected workstation adapter needs the certified attachment path with progress events, timeout semantics, and commit/ack."
			: input.delegateToTediId
				? hideDispatchAck
					? ""
					: EXPLICIT_DELEGATION_ACK
				: homePlan
					? kernelPlanAssistantContent(homePlan)
					: // Structurally unreachable: kernel-eligible turns (no
						// delegateToTediId, no homePlan) return above via the LLM
						// route. Deterministic honest fallback only — not a heuristic.
						"This turn was recorded in the Home thread.";
	const assistantChildRunId =
		delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId;
	const assistantEvent = await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: "message.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		delegatedTediId: input.delegateToTediId,
		childRunId: assistantChildRunId ?? undefined,
		payload: {
			role: "assistant",
			content: assistantContent,
			channel: "home",
			metadata: {
				homeSubject: true,
				// The visible ack carries the same stamp as the hidden one.
				...(hideDispatchAck ||
				(assistantContent === EXPLICIT_DELEGATION_ACK &&
					typeof assistantChildRunId === "string")
					? homeNarrationMetadata("delegation_ack")
					: {}),
				approvalRequestId,
				delegatedTediId: input.delegateToTediId ?? null,
				childConversationId: delegatedRun?.childConversationId ?? null,
				childRunId: assistantChildRunId,
				delegationError: delegatedRun?.error ?? null,
				delegationWorkOrder,
				homePlan,
			},
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: delegatedRun?.childConversationId,
			delegationStatus: delegatedRun?.status,
			delegationError: delegatedRun?.error,
			delegationWorkOrder,
			homePlanId: homePlan?.id,
		},
		createdAt: assistantAt,
	});
	if (homePlan) {
		await insertKernelRuntimeEvent(context, {
			organizationId,
			kind: "decision.recorded",
			conversationId,
			runId,
			messageId: assistantMessageId,
			payload: {
				status: "proposed",
				action: "home.plan.proposed",
				homePlan,
				attentionRoutes: homePlan.attentionRoutes,
			},
			runtimeMetadata: {
				...runtimeMetadata,
				homePlanId: homePlan.id,
				source: homePlan.source,
			},
			createdAt: offsetIso(createdAt, 1.5),
		});
	}
	const terminalEvent = await insertKernelRuntimeEvent(context, {
		organizationId,
		kind: delegationFailed
			? "run.failed"
			: workstationAttach
				? autoApprovedAttach
					? "approval.resolved"
					: "approval.requested"
				: "run.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		delegatedTediId: input.delegateToTediId,
		childRunId:
			delegatedRun?.childRunId ??
			childRunId ??
			workstationChildRunId ??
			undefined,
		payload: {
			status: outputStatus,
			approvalRequestId,
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			childConversationId: delegatedRun?.childConversationId ?? null,
			childRunId:
				delegatedRun?.childRunId ?? childRunId ?? workstationChildRunId,
			error: delegatedRun?.error ?? null,
			delegationWorkOrder,
			homePlan,
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: delegatedRun?.childConversationId,
			delegationStatus: delegatedRun?.status,
			delegationError: delegatedRun?.error,
			delegationWorkOrder,
			homePlanId: homePlan?.id,
		},
		createdAt: completedAt,
	});
	return settleMessageRun(context, input, {
		scope,
		routing,
		message,
		governance,
		delegation,
		delegatedRun,
		delegationFailed,
		outputStatus,
		assistantContent,
		assistantEvent,
		terminalEvent,
	});
}
