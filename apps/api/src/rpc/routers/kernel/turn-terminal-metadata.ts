import { homeDelegationApprovalId } from "@tedix/api-contract/utils/home-delegation-approval";
import { findApprovalRule } from "../approval-rule-matcher";
import { recordOrNull } from "./turn-work-intercepts";
import type { KernelRouteAttempt } from "./route-planner";
import {
	KERNEL_RUNTIME_BACKEND,
	emitProgress,
	type HomeTurnRuntimeEventInput,
	type KernelTurnWorkDeps,
	type KernelTurnWorkInput,
} from "./turn-work-context";
import { kernelWriteSummary } from "./write-card";
import type {
	DirectKernelWriteInput,
	executeDirectKernelWrite,
} from "./write-direct";
import { aggregateTurnUsage } from "./turn-usage";
import { type KernelExecutionAttempt } from "./gateway-attribution";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BodyExecutionResult } from "@tedix/api-contract/schemas/body-certification";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { HarnessSubjectVersion } from "@tedix/api-contract/schemas/harness-version";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type {
	HomePlan,
	KernelRuntimeEvent,
} from "@tedix/api-contract/schemas/kernel-runtime";
import { type KernelWriteApprovalDecision } from "@tedix/api-contract/utils/kernel-write-approval";
import { buildBodyExecutionResult } from "@tedix/api-contract/utils/body-execution-result";
import { traceBundleId as buildTraceBundleId } from "@tedix/context-core/harness-version";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import { priceKernelUsage } from "../../../services/provider-model-pricing";
import {
	kernelRunStatusToSubmissionOutcome,
	settleKernelSubmission,
} from "../../../kernel/runtime-submission-bridge";
import type {
	KernelTurnStageTimings,
	KernelTurnType,
} from "../../../kernel/turn-stage-timings";
import { type BillingPolicyDenialCode } from "./billing-reservation";
import { homeNarrationMetadata } from "./home-narration";
import type { KernelResult } from "./index";
import { recordKernelTraceEvidence } from "./kernel-trace-recording";
import { nonNullRecord } from "./runtime-shared";
import {
	type KernelWriteProposal,
	type KernelWriteProposalDeclined,
} from "./write-proposal";
import { runPreMaterializeCancelGate } from "./pre-materialize-cancel-gate";
import type { runTurnDelegationPhase } from "./turn-delegation-phase";
import { standingRulesAllowed } from "./write-proposal-parking";

function durationMs(startedAt: string, endedAt: string): number | null {
	const started = Date.parse(startedAt);
	const ended = Date.parse(endedAt);
	if (!Number.isFinite(started) || !Number.isFinite(ended)) return null;
	return Math.max(0, ended - started);
}

function summaryExcerpt(content: string | null | undefined): string | null {
	const trimmed = content?.trim();
	if (!trimmed) return null;
	return trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
}

/**
 * Compact route-decision snapshot for the durable event ledger. The full
 * decision stays on the run row (`metadata.kernelRoute`); this payload is small
 * by design: no answer text, no tool args, no message bodies, rationale capped
 * at ~300 chars. Optional keys (targetTediId/workflowHint) are omitted rather
 * than null when inapplicable. Why it exists:
 * `docs/engineering/cognition/kernel-execution-model.md`.
 */
function compactRouteDecision(
	route: KernelResult["route"] | null | undefined,
): Record<string, unknown> | null {
	if (!route) return null;
	const rationale =
		typeof route.rationale === "string" ? route.rationale.trim() : "";
	return {
		routeKind: route.routeKind,
		confidence: typeof route.confidence === "number" ? route.confidence : null,
		...(route.routeDecision ? { routeDecision: route.routeDecision } : {}),
		effortClass: route.effortClass ?? null,
		...(route.targetTediId ? { targetTediId: route.targetTediId } : {}),
		...(route.workflowHint ? { workflowHint: route.workflowHint } : {}),
		rationale:
			rationale.length > 300 ? `${rationale.slice(0, 297)}...` : rationale,
	};
}

export function prepareTurnTerminalEvidence(
	deps: KernelTurnWorkDeps,
	input: Pick<KernelTurnWorkInput, "organizationId" | "createdAt">,
	kernelResult: KernelResult | null,
) {
	const { organizationId, createdAt } = input;
	// The streamed pass is over: persist the trailing answer/rationale partial
	// now, before `settledAt` is read below, so the last delta row sorts ahead
	// of `message.completed` instead of ~0.8s behind it (see the dep's doc).
	if (deps.flushStreamedProgress) {
		try {
			deps.flushStreamedProgress();
		} catch {
			// Advisory only — never let a progress sink break the turn.
		}
	}
	// Harness evidence v1:
	// the route planner stamps a deterministic content-hash `routerVersion` on
	// every successful decision (route-planner.ts → StampedKernelRouteDecision).
	// Lift it to a top-level key on the run/event metadata so persisted evidence
	// is groupable by router version without descending into the nested
	// `kernelRoute` object. JSON-only — no schema change (the runtime D1 tables
	// have no `harness_version_id` column; that's a parked schema slice). The
	// static `KernelResult.route` type is `KernelRouteDecision` and does not
	// surface `routerVersion` (it is stamped post-parse, server-side), so we
	// read it defensively and fail soft: absent/non-string ⇒ null, never throw.
	// Null/absent on answer-less or error turns is backward compatible.
	const routerVersion: string | null = (() => {
		const candidate = (kernelResult?.route as { routerVersion?: unknown })
			?.routerVersion;
		return typeof candidate === "string" ? candidate : null;
	})();
	// Started here, resolved right before the terminal metadata needs it: the
	// ensure is its own D1 round trip and nothing between here and the terminal
	// writes reads it, so it overlaps the write-proposal / dispatch work instead
	// of serializing ahead of it. Fail-soft: null on any failure, never throws.
	const kernelHarnessVersionWork: Promise<HarnessSubjectVersion | null> =
		routerVersion && deps.ensureKernelHarnessVersion
			? Promise.resolve()
					.then(() =>
						deps.ensureKernelHarnessVersion?.({
							organizationId,
							routerVersion,
							createdAt,
						}),
					)
					.then((ensured) => ensured?.version ?? null)
					.catch((error: unknown) => {
						console.warn({
							component: "kernel.turn_work",
							event: "harness_version_ensure_failed",
							error: safeExceptionTopology(error),
						});
						return null;
					})
			: Promise.resolve(null);
	return { routerVersion, kernelHarnessVersionWork };
}

export async function settleKernelTurn(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	options: {
		stageTimings: KernelTurnStageTimings;
		kernelResult: KernelResult | null;
		homePlan: HomePlan | null;
		observeOnly: boolean;
		executionAttempts: KernelExecutionAttempt[];
		routeAttempts: KernelRouteAttempt[];
		billingDenialCode: BillingPolicyDenialCode | null;
		residencyDenialMessage: string | null;
		answerIncomplete: boolean;
		pendingDelegationRunId: string | null;
		evidence: ReturnType<typeof prepareTurnTerminalEvidence>;
		delegation: Awaited<ReturnType<typeof runTurnDelegationPhase>>;
		write: {
			writeProposal: KernelWriteProposal | null;
			writeApprovalRequestId: string | null;
			preparedAutoWrite?: Pick<
				DirectKernelWriteInput,
				"approval" | "requestedAudit"
			>;
			writeProposalActive: boolean;
			writeApprovalDecision: KernelWriteApprovalDecision | null;
			writeWillAutoResolve: boolean;
			declinedRecord: KernelWriteProposalDeclined | null;
		};
		modelUnavailable: boolean;
		routeRetryScheduled: boolean;
		routeRetryAt: string | null;
		assistantContent: string;
	},
) {
	const {
		organizationId,
		conversationId,
		runId,
		userMessageId,
		assistantMessageId,
		content,
		createdAt,
		assistantAt,
		completedAt,
		approvalRequestId,
		delegationWorkOrder,
		runRowMetadata,
		runtimeMetadata,
	} = input;
	const {
		stageTimings,
		kernelResult,
		homePlan,
		observeOnly,
		executionAttempts,
		routeAttempts,
		billingDenialCode,
		residencyDenialMessage,
		answerIncomplete,
		pendingDelegationRunId,
		modelUnavailable,
		routeRetryScheduled,
		routeRetryAt,
		assistantContent,
	} = options;
	const { routerVersion, kernelHarnessVersionWork } = options.evidence;
	const {
		delegationApprovalActive,
		delegationDeferred,
		delegationAgentReview,
		agentReviewPending,
		delegationApprovalExpiresAt,
		autoDelegation,
		autoDelegationWorkItemId,
		autoDispatch,
		autoDispatchSucceeded,
		autoDispatchFailed,
		autoDelegatedTediId,
		autoChildRunId,
		canceledBeforeDispatch,
	} = options.delegation;
	const {
		writeProposal,
		writeApprovalRequestId,
		preparedAutoWrite,
		writeProposalActive,
		writeWillAutoResolve,
		declinedRecord,
	} = options.write;
	let { writeApprovalDecision } = options.write;
	const requiresApproval =
		Boolean(homePlan) || writeProposalActive || delegationApprovalActive;
	const dispatchAwareStatus: TediRunStatus = modelUnavailable
		? routeRetryScheduled
			? "queued"
			: "failed"
		: requiresApproval
			? "requires_approval"
			: autoDispatchSucceeded || delegationDeferred
				? "queued"
				: autoDispatchFailed
					? "failed"
					: "completed";
	const dispatchAwareProgress = deps.homeRunProgress({
		eventCount: autoDispatchSucceeded ? 1 : 0,
		status: dispatchAwareStatus,
	});
	// Real terminal wall clock. The persist-first `completedAt` argument is a
	// +2ms ordering placeholder minted before the asynchronous turn body starts;
	// exposing it as the run completion timestamp made an 11s turn look like a
	// 2ms turn even though bodyExecutionResult carried the correct duration.
	const settledAt = deps.nowIso();
	const dispatchAwareCompletedAt =
		dispatchAwareStatus === "queued" ||
		dispatchAwareStatus === "requires_approval"
			? null
			: settledAt;
	const dispatchWorkOrder = autoDelegation?.workOrder ?? delegationWorkOrder;
	// A Home answer is a finished turn: nothing is queued, parked or waiting on
	// a delegation choice. Every other settled-but-undispatched route (a
	// delegate recommendation the router could not dispatch, a handoff
	// suggestion, a human question) keeps the needs_delegation sentinel.
	const answeredInHome = kernelResult?.route?.routeKind === "answer_in_home";
	const terminalPayloadStatus = modelUnavailable
		? routeRetryScheduled
			? "queued"
			: "failed"
		: observeOnly
			? "completed"
			: requiresApproval
				? "requires_approval"
				: autoDispatchSucceeded || delegationDeferred
					? "queued"
					: autoDispatchFailed
						? "failed"
						: answeredInHome
							? "completed"
							: "needs_delegation";
	// Three independent reads the terminal metadata needs, in flight together:
	// the harness version (started after the kernel returned), the usage price
	// (D1 rate lookups per attempt) and the current run row (metadata merge +
	// cancel gate below). No write touches the run row between here and the
	// cancel gate, so reading it before pricing observes the same state.
	const [kernelHarnessVersion, price, currentRun] = await Promise.all([
		kernelHarnessVersionWork,
		priceKernelUsage(deps.env, { attempts: executionAttempts }),
		getKernelRuntimeRun(deps.db, { id: runId, organizationId }).catch(
			() => undefined,
		),
	]);
	const traceBundleId = kernelHarnessVersion ? buildTraceBundleId(runId) : null;
	// Aggregate routing, ranking, and post-route judgments from unique receipts.
	// Missing provider counters stay unknown instead of understating turn usage.
	const routeUsage = aggregateTurnUsage(
		kernelResult?.routeUsage,
		executionAttempts,
	);
	// Route-decision half of the orchestration trace: a compact snapshot of the
	// kernel's typed route decision for the terminal event payload. Null only
	// when the planner produced no route (model unavailable) — every routed turn
	// (answer_in_home included) carries it.
	const routeDecision = compactRouteDecision(kernelResult?.route);
	// Complete turn total is known only when every execution reports usage.
	const turnTokensUsed: number | null =
		routeUsage?.inputTokens !== null &&
		routeUsage?.outputTokens !== null &&
		routeUsage !== null
			? (routeUsage.inputTokens ?? 0) + (routeUsage.outputTokens ?? 0) || null
			: null;
	const modelCostUsd = price.costUsd;
	// True end-of-turn wall clock. The `createdAt`/`completedAt` inputs are
	// persist-first placeholders (createdAt + 2ms) minted by `startKernelTurn`
	// before this work ran, so deriving duration from them reported ~2ms instead
	// of the real multi-second turn. Stamp the settle moment from the injected
	// clock so body-execution `endedAt`/`durationMs` reflect actual latency.
	// Latency split by what the turn actually was: the route decision, not the
	// dispatch outcome — a delegate_tedi route whose dispatch failed still paid
	// the delegated turn's serial pre-answer work.
	const turnType: KernelTurnType =
		kernelResult?.route?.routeKind === "propose_tool_write"
			? "write_proposal"
			: kernelResult?.route?.routeKind === "delegate_tedi"
				? "delegated"
				: "answer";
	const bodyExecutionResult: BodyExecutionResult = buildBodyExecutionResult({
		id: `${runId}:body-execution-result`,
		bodyKind: "kernel",
		status: modelUnavailable
			? routeRetryScheduled
				? "blocked"
				: "failed"
			: writeProposalActive || homePlan
				? "blocked"
				: autoDispatchFailed
					? "failed"
					: "completed",
		runId,
		tediId: null,
		orgId: organizationId,
		conversationId,
		sessionKey: conversationId,
		harnessVersionId: kernelHarnessVersion?.id ?? null,
		traceBundleId,
		startedAt: createdAt,
		endedAt: settledAt,
		durationMs: durationMs(createdAt, settledAt),
		summary: summaryExcerpt(assistantContent),
		structuredResult: {
			homeStatus: dispatchAwareStatus,
			routeKind: kernelResult?.route?.routeKind ?? null,
			routerVersion,
			harnessSubjectKind: kernelHarnessVersion?.subjectKind ?? null,
			harnessSubjectId: kernelHarnessVersion?.subjectId ?? null,
			writeProposalActive,
			autoDispatchStatus: autoDispatch?.status ?? null,
		},
		// Route-planner LLM usage/cost (null fields when the planner fell back).
		...(routeUsage ? { usage: routeUsage } : {}),
		cost: {
			billingType: "included",
			biller: "kernel",
			modelCostUsd,
			totalCostUsd: modelCostUsd,
			pricing: price.pricing,
		},
		error: modelUnavailable
			? billingDenialCode
				? {
						kind: "policy" as const,
						message:
							residencyDenialMessage ??
							`Runtime inference blocked by billing policy (${billingDenialCode})`,
						retryable: false,
					}
				: {
						kind: "model" as const,
						message: answerIncomplete
							? "Home stopped before finishing its answer"
							: "Configured kernel model did not produce a valid route decision",
						retryable: true,
					}
			: null,
		session: {
			beforeRef: null,
			afterRef: `kernel_runtime_runs:${runId}`,
			adapterSessionRef: null,
			clearSession: false,
		},
		approvalIds: writeApprovalRequestId ? [writeApprovalRequestId] : [],
		runtimeServices: ["kernel-runtime", "home", "mcp"],
	});
	const routeFailure =
		modelUnavailable && !billingDenialCode
			? {
					code: "HOME_ROUTE_UNAVAILABLE",
					retryable: routeRetryScheduled,
					retryRunId: runId,
				}
			: null;
	const turnRunMetadata = {
		...runRowMetadata,
		routeFailure,
		routeAttempts: [
			...(Array.isArray(runRowMetadata.routeAttempts)
				? runRowMetadata.routeAttempts
				: []),
			...routeAttempts,
		],
		routeRetryAt,
		...(homePlan ? { homePlan } : {}),
		...(writeProposalActive && writeProposal
			? {
					approvalRequestId: writeApprovalRequestId,
					kernelWriteProposal: {
						appSlug: writeProposal.appSlug,
						toolName: writeProposal.toolName,
						summary: kernelWriteSummary(writeProposal),
						args: writeProposal.args,
						riskTier: writeProposal.riskTier,
						transport: writeProposal.transport,
					},
				}
			: {}),
		// Trusted-write gating decision (auto-resolve vs human gate) for audit.
		...(writeApprovalDecision
			? {
					kernelWriteApproval: {
						autoResolve: writeApprovalDecision.autoResolve,
						source: writeApprovalDecision.source,
						reason: writeApprovalDecision.reason,
						willAutoResolve: writeWillAutoResolve,
					},
				}
			: {}),
		// Fail-soft must not be fail-silent: when a propose_tool_write route
		// produced no card, the run records why (diagnosis without log tails).
		...(declinedRecord
			? {
					kernelWriteProposalDeclined: {
						stage: declinedRecord.stage,
						...(declinedRecord.canonicalLookup
							? { canonicalLookup: declinedRecord.canonicalLookup }
							: {}),
						...(declinedRecord.detail
							? { detail: declinedRecord.detail.slice(0, 200) }
							: {}),
					},
				}
			: {}),
		...(!observeOnly && !modelUnavailable && kernelResult?.route?.modelRef
			? { modelRef: kernelResult.route.modelRef }
			: {}),
		kernelRoute: observeOnly ? null : (kernelResult?.route ?? null),
		...(observeOnly
			? {
					kernelObservation: {
						selectedRoute: kernelResult?.route ?? null,
						outcome: kernelResult?.route
							? "effects_suppressed"
							: "observation_failed",
					},
				}
			: {}),
		kernelEvidence: null,
		...(pendingDelegationRunId ? { pendingDelegationRunId } : {}),
		// delegate_tedi authorization evidence: the constructed work order + the
		// fail-closed dispatch verdict (mode auto|needs_approval|blocked). Recorded
		// for observability + the next-slice auto-dispatch; null on non-delegation
		// turns. JSON-only — no schema change (runtime D1 metadata is a JSON bag).
		homeDelegation: observeOnly
			? null
			: kernelResult?.delegation
				? {
						...kernelResult.delegation,
						...(delegationAgentReview
							? { agentReview: delegationAgentReview }
							: {}),
						...(delegationApprovalExpiresAt
							? { expiresAt: delegationApprovalExpiresAt }
							: {}),
					}
				: null,
		...(observeOnly
			? { executionPolicy: "observe_only", effectsSuppressed: true }
			: {}),
		...(autoDelegatedTediId && autoChildRunId
			? {
					childConversationId: autoDispatch?.childConversationId ?? null,
					childRunId: autoChildRunId,
					delegatedTediId: autoDelegatedTediId,
					delegationStatus: autoDispatch?.status ?? "queued",
				}
			: {}),
		// Linkage: stamp the Work Item id so reconcile resolves it from the
		// run-metadata fast path (resolveDelegationWorkItemId), same as the
		// explicit `delegateToTediId` path. Fallback = sourceIntentId=childRunId.
		...(autoDelegationWorkItemId
			? { workItemId: autoDelegationWorkItemId }
			: {}),
		// Autonomous dispatch outcome (present only when the verdict was `auto`
		// and dispatch was attempted). Records the spawned child run id + status
		// so the operator can follow the supervised run; null on every other turn.
		...(autoDispatch
			? {
					homeAutoDispatch: {
						delegatedTediId: autoDelegatedTediId,
						childRunId: autoChildRunId,
						status: autoDispatch.status,
						...(autoDispatch.error
							? { error: autoDispatch.error.slice(0, 200) }
							: {}),
					},
				}
			: {}),
		// Top-level mirror of the route's content-hash version (also nested in
		// `kernelRoute.routerVersion`) so the run row is queryable by version
		// without descending into the route object. Null on route-less turns.
		...(routerVersion ? { routerVersion } : {}),
		...(kernelResult
			? {
					contextManifest: {
						...kernelResult.contextManifest,
						inputTokens: routeUsage?.inputTokens ?? null,
					},
				}
			: {}),
		...(kernelHarnessVersion
			? {
					harnessVersionId: kernelHarnessVersion.id,
					harnessSubjectKind: kernelHarnessVersion.subjectKind,
					harnessSubjectId: kernelHarnessVersion.subjectId,
				}
			: {}),
		// Per-stage first-token latency snapshot (kernel/turn-stage-timings.ts):
		// turn-type + cold/warm-isolate tags, enqueue→work gap, and ms offsets
		// for each stage boundary the turn passed. Rides this existing terminal
		// metadata write — never a separate persist — and reaches the operator
		// via readRun → Tedix OS loadHomeRun like every other metadata key.
		kernelTurnTimings: {
			...stageTimings.snapshot({
				enqueuedAt: createdAt,
				settledAt,
				turnType,
			}),
			routeAttempts,
		},
		// Route-pass hedge record (route-planner.ts `KernelRouteHedge`): whether
		// a second identical request fired, which one won, and what the loser
		// consumed. Present on every streamed route pass, fired or not, so the
		// fire rate is readable from run metadata.
		...(kernelResult?.routeHedge
			? { kernelRouteHedge: kernelResult.routeHedge }
			: {}),
		bodyExecutionResult,
	};
	const currentRunMetadata = recordOrNull(currentRun?.metadata);
	const currentRunStatus =
		typeof currentRun?.status === "string" ? currentRun.status : null;
	const preMaterializeCanceled = await runPreMaterializeCancelGate({
		deps,
		organizationId,
		conversationId,
		runId,
		userMessageId,
		assistantMessageId,
		createdAt,
		assistantAt,
		completedAt,
		homePlan: input.homePlan,
		runRowMetadata,
		runtimeMetadata,
		canceledBeforeDispatch,
		currentRunStatus,
		currentRunMetadata,
		autoDispatchSucceeded,
		autoDelegatedTediId,
		autoChildRunId,
		autoDispatch,
	});
	if (preMaterializeCanceled) return preMaterializeCanceled;
	if (routeRetryScheduled) {
		// Persist the SDK alarm before advertising a queued retry. Its callback
		// claims only this queued run, so cancellation always wins.
		await deps.scheduleRouteRedrive!(input);
	}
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
					: "Model unavailable"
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
	// Reconcile the auxiliary submission ledger only after the operator-visible
	// transcript is durable. Submission settlement is fail-soft, multi-step
	// (reserve → finalize → `submission.settled`, stamped with the wall clock,
	// so it stays last in the stream) and can contend on D1; it must never
	// hold the answer behind it. Non-terminal kernel statuses leave the
	// submission in flight as before.
	// Post-settlement work that must not delay the settled answer. `holdAfterSettle`
	// (inline path: `context.waitUntil`; KernelDO: a tracker parked on the DO's
	// waitUntil once the live turn state clears) keeps each promise alive;
	// without a holder the turn body awaits them before resolving, so nothing
	// is ever detached in a context that could drop it. Every held promise is
	// caught: a lost title or trace bundle is logged, never a broken settle.
	const heldAfterSettle: Promise<void>[] = [];
	const holdAfterSettle = (event: string, work: Promise<unknown>): void => {
		const safe = work.then(
			() => undefined,
			(error: unknown) => {
				console.warn({
					component: "kernel.turn_work",
					event,
					error: safeExceptionTopology(error),
				});
			},
		);
		if (deps.holdAfterSettle) deps.holdAfterSettle(safe);
		else heldAfterSettle.push(safe);
	};
	// Deferred history fold (index.ts, dormant without a per-request budget):
	// runs after the answer has left, held like the title and trace work, and
	// persists the checkpoint the next turn starts from.
	if (kernelResult?.deferredHistoryCompaction) {
		try {
			holdAfterSettle(
				"history_compaction_failed",
				kernelResult.deferredHistoryCompaction(),
			);
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "history_compaction_failed",
				error: safeExceptionTopology(error),
			});
		}
	}
	// Conversation auto-title (ChatGPT parity): when this settle completed the
	// conversation's first exchange and no label exists yet, generate a short
	// title from the exchange, after the terminal patch and transcript events
	// are durable — a lost title is acceptable, a broken settle is not. Skipped
	// on model-unavailable turns (no real reply to summarize). The dep owns the
	// guard + LLM + persist. A `void` return means the dep already parked the
	// work on a real `waitUntil`; a returned promise is held as above (bounded:
	// 10s LLM abort inside). The try/catch shields a synchronously throwing sink.
	if (!modelUnavailable && deps.generateConversationTitle) {
		try {
			const titleWork = deps.generateConversationTitle({
				organizationId,
				conversationId,
				runId,
				userContent: content,
				assistantContent,
			});
			if (titleWork)
				holdAfterSettle("conversation_title_dispatch_failed", titleWork);
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "conversation_title_dispatch_failed",
				error: safeExceptionTopology(error),
			});
		}
	}
	// Wake the approval tedi only after the run parked: its decision resolves
	// against the requires_approval row.
	if (
		agentReviewPending &&
		delegationAgentReview?.proposalId &&
		deps.wakeDelegationAgentReview
	) {
		try {
			const wake = deps.wakeDelegationAgentReview({
				organizationId,
				proposalId: delegationAgentReview.proposalId,
			});
			if (wake) await wake;
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "delegation_agent_review_wake_failed",
				error: safeExceptionTopology(error),
			});
		}
	}
	// Trusted-write auto-resolve (after parking): the run is now requires_approval
	// and the approval.requested event has landed — the audit row exists. When the
	// write is policy-trusted+low-risk or session pre-authorized, settle it through
	// the same latch a human approval uses (resolvedBy:'policy'), executing the
	// stored call in-turn. Fail-soft: a null result leaves the row pending so a
	// human can still resolve it — the per-click tax is removed only on a clean
	// auto-resolution, never the audit trail.
	if (
		(!preparedAutoWrite || fallbackRuleMatched) &&
		writeWillAutoResolve &&
		writeApprovalRequestId &&
		writeApprovalDecision &&
		deps.autoResolveKernelWrite
	) {
		writeAutoResolveResult = await deps
			.autoResolveKernelWrite({
				approvalRequestId: writeApprovalRequestId,
				organizationId,
				runId,
				conversationId,
				decision: writeApprovalDecision,
			})
			.catch((error) => {
				console.warn({
					component: "kernel.turn_work",
					event: "write_auto_resolve_failed",
					error: safeExceptionTopology(error),
				});
				return null;
			});
	}
	// Trace evidence (R2 folder + D1 bundle index) is read by later harness
	// views, never by the settled answer or the client's next read — held, not
	// awaited.
	if (kernelHarnessVersion && traceBundleId && deps.recordKernelTraceBundle) {
		const traceWork = recordKernelTraceEvidence({
			kernelHarnessVersion,
			traceBundleId,
			recordKernelTraceBundle: deps.recordKernelTraceBundle,
			writeKernelTraceBundle: deps.writeKernelTraceBundle,
			errorMessage: deps.errorMessage,
			organizationId,
			conversationId,
			runId,
			createdAt: completedAt,
			assistantEventId: assistantEvent.id,
			terminalEventId: terminalEvent.id,
			runRowMetadata,
			kernelResult,
			assistantContent,
			bodyExecutionResult,
			outcome: requiresApproval ? "escalated" : "success",
			routerVersion,
			contextManifest: turnRunMetadata.contextManifest ?? {},
		});
		holdAfterSettle("trace_evidence_record_failed", traceWork);
	}
	const submissionOutcome = kernelRunStatusToSubmissionOutcome(
		writeAutoResolveResult?.finalStatus ?? dispatchAwareStatus,
	);
	if (submissionOutcome) {
		// Held, not awaited: the multi-step submission settle measured 0.7-0.8 s
		// of D1 round trips between the terminal write and the answer leaving
		// (stage marks settleWriteEnded → turnEnded). The run row and the
		// transcript are already terminal; `submission.settled` still lands
		// last because it starts after them.
		holdAfterSettle(
			"submission_settle_failed",
			settleKernelSubmission(deps.db, {
				runId,
				organizationId,
				conversationId,
				outcome: submissionOutcome,
			}),
		);
	}
	// No holder was injected: the turn body itself keeps the post-settlement
	// work alive (each promise is already caught above).
	if (heldAfterSettle.length > 0) await Promise.all(heldAfterSettle);
	// When a trusted write auto-resolved in-turn, the settle hook transitioned the
	// run past requires_approval to its terminal state — reflect that in the
	// returned snapshot so the immediate response isn't a stale "requires_approval".
	// (Fail-soft: no clean execution ⇒ the parked snapshot stands and a human card
	// remains.)
	const autoResolvedStatus =
		writeAutoResolveResult?.executed && writeAutoResolveResult.finalStatus
			? writeAutoResolveResult.finalStatus
			: null;
	const effectiveStatus: TediRunStatus =
		autoResolvedStatus ?? dispatchAwareStatus;
	const effectiveCompletedAt = autoResolvedStatus
		? settledAt
		: dispatchAwareCompletedAt;
	const replyEvent = writeAutoResolveResult?.assistantEvent ?? assistantEvent;
	const replyContent =
		typeof replyEvent.payload?.content === "string"
			? replyEvent.payload.content
			: assistantContent;
	const run: HomeRun = {
		id: runId,
		organizationId,
		conversationId,
		status: effectiveStatus,
		inputMessageId: userMessageId,
		outputMessageId: replyEvent.messageId ?? assistantMessageId,
		delegatedTediId: autoDelegatedTediId,
		childRunId: autoChildRunId,
		runtime: {
			backend: KERNEL_RUNTIME_BACKEND,
			externalId: runId,
			metadata: {
				...runtimeMetadata,
				childConversationId: autoDispatch?.childConversationId,
				delegationStatus: autoDispatch?.status,
				delegationError: autoDispatch?.error,
				delegationWorkOrder: dispatchWorkOrder,
			},
		},
		startedAt: createdAt,
		completedAt: effectiveCompletedAt,
		createdAt,
		updatedAt: settledAt,
		metadata: writeAutoResolveResult?.assistantEvent
			? {
					...mergedTurnRunMetadata,
					kernelRoute: {
						...nonNullRecord(mergedTurnRunMetadata.kernelRoute),
						answer: replyContent,
					},
				}
			: mergedTurnRunMetadata,
		progress: dispatchAwareProgress,
	};
	stageTimings.mark("turnEnded");
	return {
		idempotencyKey: runId,
		conversationId,
		status:
			autoResolvedStatus === "completed" || autoResolvedStatus === "failed"
				? autoResolvedStatus
				: modelUnavailable
					? routeRetryScheduled
						? ("queued" as const)
						: ("failed" as const)
					: requiresApproval
						? ("requires_approval" as const)
						: autoDispatchSucceeded || delegationDeferred
							? ("queued" as const)
							: autoDispatchFailed
								? ("failed" as const)
								: answeredInHome
									? ("completed" as const)
									: ("needs_delegation" as const),
		run,
		homePlan: homePlan ?? undefined,
		assistantMessage: {
			id: replyEvent.messageId ?? assistantMessageId,
			organizationId,
			conversationId,
			runId,
			role: "assistant" as const,
			status: "completed" as const,
			content: replyContent,
			runtime: replyEvent.runtime,
			createdAt: replyEvent.createdAt,
			startedAt: replyEvent.createdAt,
			completedAt: run.completedAt,
			metadata: replyEvent.payload,
		},
		error: undefined,
	};
}
