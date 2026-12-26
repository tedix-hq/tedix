import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import { homeDelegationApprovalId } from "@tedix/api-contract/utils/home-delegation-approval";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { findApprovalRule } from "../approval-rule-matcher";
import { homeNarrationMetadata } from "./home-narration";
import type { TurnSettlementEvidence } from "./turn-settle-evidence";
import type { buildTurnLedgerMetadata } from "./turn-settle-ledger-metadata";
import type { TurnSettlementUsage } from "./turn-settle-usage";
import type { TurnSettlementOptions } from "./turn-terminal-metadata";
import type {
	HomeTurnRuntimeEventInput,
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";
import { emitProgress } from "./turn-work-progress";
import type { executeDirectKernelWrite } from "./write-direct";
import { standingRulesAllowed } from "./write-proposal-parking";

export async function persistTurnLedger(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: TurnSettlementOptions,
	settlement: TurnSettlementEvidence,
	usage: TurnSettlementUsage,
	{ routeFailure, turnRunMetadata }: ReturnType<typeof buildTurnLedgerMetadata>,
	currentRunMetadata: Record<string, unknown> | null,
) {
	const {
		organizationId,
		conversationId,
		runId,
		assistantMessageId,
		userMessageId,
		approvalRequestId,
		runtimeMetadata,
	} = input;
	const {
		stageTimings,
		assistantContent,
		kernelResult,
		homePlan,
		modelUnavailable,
		routeRetryScheduled,
		billingDenialCode,
		residencyDenialMessage,
	} = options;
	const {
		delegationApprovalActive,
		autoDispatch,
		autoDispatchSucceeded,
		autoDelegatedTediId,
		autoChildRunId,
	} = options.delegation;
	const {
		writeProposal,
		writeProposalActive,
		writeApprovalRequestId,
		preparedAutoWrite,
	} = options.write;
	let { writeApprovalDecision } = options.write;
	const {
		dispatchAwareStatus,
		dispatchAwareProgress,
		dispatchAwareCompletedAt,
		settledAt,
		dispatchWorkOrder,
		requiresApproval,
		terminalPayloadStatus,
	} = settlement;
	const { routeUsage, turnTokensUsed, routeDecision, kernelHarnessVersion } =
		usage;
	const { routerVersion } = options.evidence;
	const mergedTurnRunMetadata = currentRunMetadata
		? { ...currentRunMetadata, ...turnRunMetadata }
		: turnRunMetadata;
	// Last advisory stage before the terminal patch + transcript events land.
	emitProgress(deps, "Finalizing", undefined, undefined, "finalizing");
	// running → terminal/requires_approval only: an operator cancel
	// that landed while the kernel was in flight wins over this patch.
	const runTransition = {
		id: runId,
		organizationId,
		fromStatus: "running" as const,
		patch: {
			status: dispatchAwareStatus,
			outputMessageId: assistantMessageId,
			progressValue: dispatchAwareProgress.current,
			progressLabel: dispatchAwareProgress.label,
			progressDetail: dispatchAwareProgress.detail,
			completedAt: dispatchAwareCompletedAt,
			updatedAt: settledAt,
			metadata: toJsonRecord(mergedTurnRunMetadata),
			// Parent↔child link columns for reconciliation parity with the forced
			// delegateToTediId path — set only on a successful auto-dispatch.
			...(autoDelegatedTediId && autoChildRunId
				? { delegatedTediId: autoDelegatedTediId, childRunId: autoChildRunId }
				: {}),
		},
	};
	const assistantEventInput: HomeTurnRuntimeEventInput = {
		organizationId,
		kind: "message.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		delegatedTediId: autoDelegatedTediId ?? undefined,
		childRunId: autoChildRunId ?? undefined,
		payload: {
			role: "assistant",
			content: assistantContent,
			channel: "home",
			// Usage invariant: kernel turns always report token counts when the
			// route-planner LLM round-trip succeeds. Null on fail-soft turns only.
			...(turnTokensUsed !== null ? { tokensUsed: turnTokensUsed } : {}),
			// Canonical per-turn usage breakdown (the same `routeUsage` object the
			// bodyExecutionResult carries) under `payload.usage`, so the cognitive
			// ledger's typed `TediRuntimeEvent.usage` field is populated on read.
			// `tokensUsed` stays as the scalar analytics mirror.
			...(routeUsage ? { usage: routeUsage } : {}),
			metadata: {
				homeSubject: true,
				approvalRequestId:
					writeApprovalRequestId ??
					approvalRequestId ??
					(delegationApprovalActive ? homeDelegationApprovalId(runId) : null),
				delegatedTediId: autoDelegatedTediId,
				childConversationId: autoDispatch?.childConversationId ?? null,
				childRunId: autoChildRunId,
				delegationError: autoDispatch?.error ?? null,
				delegationWorkOrder: dispatchWorkOrder,
				homePlan,
				// One delegation = one row. A succeeded auto-dispatch stamps
				// `delegatedTediId` + `childRunId` above, which is exactly what Tedix OS
				// builds the delegation receipt from — so this turn already renders
				// "Delegated to {tedi} · Working…" and the ack prose ("On it —
				// delegating to {tedi} now…") is a duplicate. Gated on the dispatch
				// outcome, not on the ack text: a `needs_approval` delegation writes
				// no child run, renders no receipt, and keeps its prose (it is the
				// only surface asking the operator to approve).
				...(autoDispatchSucceeded &&
				kernelResult?.route?.routeKind === "delegate_tedi"
					? homeNarrationMetadata("delegation_ack")
					: {}),
				...(writeProposalActive && writeProposal
					? {
							kernelWriteProposal: {
								appSlug: writeProposal.appSlug,
								toolName: writeProposal.toolName,
								args: writeProposal.args,
								transport: writeProposal.transport,
							},
						}
					: {}),
			},
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: autoDispatch?.childConversationId,
			delegationStatus: autoDispatch?.status,
			delegationError: autoDispatch?.error,
			delegationWorkOrder: dispatchWorkOrder,
			// Stamp the router version onto the event ledger (not just the run
			// row) so the transcript event carries the harness version too.
			...(routerVersion ? { routerVersion } : {}),
			...(kernelHarnessVersion
				? {
						harnessVersionId: kernelHarnessVersion.id,
						harnessSubjectKind: kernelHarnessVersion.subjectKind,
						harnessSubjectId: kernelHarnessVersion.subjectId,
					}
				: {}),
		},
		// This row is appended after every streamed answer delta. Do not reuse the
		// persist-first `assistantAt` placeholder (+1 ms from enqueue): the durable
		// offset stream is ordered by (createdAt, id), so backdating this late insert
		// places the final frame behind an already-advanced live cursor and leaves OS
		// stuck on the preceding `finalizing` phase forever.
		createdAt: settledAt,
	};
	const terminalEventInput: HomeTurnRuntimeEventInput = {
		organizationId,
		// A scheduled retry stays non-terminal; billing and exhausted retries fail.
		kind: modelUnavailable
			? routeRetryScheduled
				? "step.retry"
				: "run.failed"
			: requiresApproval
				? "approval.requested"
				: "run.completed",
		conversationId,
		runId,
		messageId: assistantMessageId,
		delegatedTediId: autoDelegatedTediId ?? undefined,
		childRunId: autoChildRunId ?? undefined,
		payload: {
			status: terminalPayloadStatus,
			...(routeFailure ? { routeFailure } : {}),
			approvalRequestId:
				writeApprovalRequestId ??
				approvalRequestId ??
				(delegationApprovalActive ? homeDelegationApprovalId(runId) : null),
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			childConversationId: autoDispatch?.childConversationId ?? null,
			childRunId: autoChildRunId,
			error: modelUnavailable
				? billingDenialCode
					? (residencyDenialMessage ??
						`Billing policy denied inference (${billingDenialCode})`)
					: (options.ownProviderMessage ?? "Model unavailable")
				: null,
			delegationError: autoDispatch?.error ?? null,
			delegationWorkOrder: dispatchWorkOrder,
			homePlan,
			...(homePlan ? { action: "home.plan.proposed" } : {}),
			// The full route decision stays in the run metadata.
			route: routeDecision,
			// Usage invariant: carry token counts on the terminal event so analytics
			// queries can sum across run.completed rows without joining message.completed.
			...(turnTokensUsed !== null ? { tokensUsed: turnTokensUsed } : {}),
			// Canonical per-turn usage breakdown promoted into `TediRuntimeEvent.usage`.
			...(routeUsage ? { usage: routeUsage } : {}),
		},
		runtimeMetadata: {
			...runtimeMetadata,
			childConversationId: autoDispatch?.childConversationId,
			delegationStatus: autoDispatch?.status,
			delegationError: autoDispatch?.error,
			delegationWorkOrder: dispatchWorkOrder,
			...(routerVersion ? { routerVersion } : {}),
			...(kernelHarnessVersion
				? {
						harnessVersionId: kernelHarnessVersion.id,
						harnessSubjectKind: kernelHarnessVersion.subjectKind,
						harnessSubjectId: kernelHarnessVersion.subjectId,
					}
				: {}),
		},
		// Keep the terminal receipt strictly after `message.completed` in the same
		// run-local offset stream even when settlement completes within one clock ms.
		createdAt: deps.offsetIso(settledAt, 1),
	};
	// The terminal run patch, `message.completed` and the terminal receipt land
	// together: one D1 batch when the batched persist is wired, otherwise the
	// same three writes in sequence. The stream order (message.completed before
	// the receipt) is carried by `createdAt`, not by write order.
	let fallbackRuleMatched = false;
	let writeAutoResolveResult:
		| Awaited<ReturnType<typeof executeDirectKernelWrite>>
		| {
				executed: boolean;
				finalStatus: TediRunStatus | null;
				assistantEvent: KernelRuntimeEvent | null;
		  }
		| null = null;
	if (preparedAutoWrite && writeApprovalDecision && deps.executeDirectWrite) {
		try {
			writeAutoResolveResult = await deps.executeDirectWrite({
				...preparedAutoWrite,
				decision: writeApprovalDecision,
				runId,
				conversationId,
				metadata: mergedTurnRunMetadata,
				holdAfterSettle: deps.holdAfterSettle,
			});
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "direct_write_failed",
				error: safeExceptionTopology(error),
			});
			const existing = await getApprovalRequestById(
				deps.db,
				preparedAutoWrite.approval.id,
			);
			if (existing?.status === "approved") throw error;
			const approval =
				existing ??
				(await createApprovalRequestWithAudit(
					deps.db,
					preparedAutoWrite.approval,
					preparedAutoWrite.requestedAudit,
				));
			const rule = standingRulesAllowed(input)
				? await findApprovalRule(deps.db, approval, organizationId)
				: undefined;
			fallbackRuleMatched = Boolean(rule);
			if (rule)
				writeApprovalDecision = {
					autoResolve: true,
					source: "policy",
					reason: rule.approvalReason,
				};
		}
	}
	let assistantEvent: KernelRuntimeEvent;
	let terminalEvent: KernelRuntimeEvent;
	if (
		writeAutoResolveResult &&
		"terminalEvent" in writeAutoResolveResult &&
		writeAutoResolveResult.assistantEvent &&
		writeAutoResolveResult.terminalEvent
	) {
		assistantEvent = writeAutoResolveResult.assistantEvent;
		terminalEvent = writeAutoResolveResult.terminalEvent;
	} else if (deps.persistTurnSettlement) {
		const persisted = await deps.persistTurnSettlement({
			holdAfterSettle: deps.holdAfterSettle,
			run: runTransition,
			events: [assistantEventInput, terminalEventInput],
		});
		assistantEvent = persisted.assistantEvent;
		terminalEvent = persisted.terminalEvent;
	} else {
		await transitionKernelRuntimeRunStatus(deps.db, runTransition);
		assistantEvent = await deps.insertKernelRuntimeEvent(assistantEventInput);
		terminalEvent = await deps.insertKernelRuntimeEvent(terminalEventInput);
	}
	stageTimings.mark("settleWriteEnded");
	return {
		mergedTurnRunMetadata,
		assistantEvent,
		terminalEvent,
		writeApprovalDecision,
		fallbackRuleMatched,
		writeAutoResolveResult,
	};
}
