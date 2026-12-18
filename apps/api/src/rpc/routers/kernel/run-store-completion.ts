import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { kernelSpanContext } from "./gateway-attribution";
import type { TediRuntimeEventKind } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import {
	homeRuntimeEventId,
	subagentOutcomeEventKind,
} from "@tedix/api-contract/utils/runtime-events";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import { type BaseContext } from "../../orpc";
import {
	readChildRunFinalAssistantResult,
	readChildRunFullResult,
} from "./child-run-reads";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	delegatedStopFromSummary,
	extractTechnicalReport,
	parseDelegationBlocker,
	stripSyntheticMarkers,
} from "./delegated-stop";
import {
	type BlockerRecoveryResult,
	recoverBlockedDelegation,
} from "./delegation-blocker-recovery";
import type { DelegationAttemptResult } from "./delegation-disposition";
import { resolveDelegationWorkItemId } from "./delegation-work-item-link";
import { homeNarrationMetadata } from "./home-narration";
import { type KernelEnv, configuredKernelRouteModel } from "./llm";
import {
	DELEGATION_SYNTHESIS_SYSTEM_PROMPT,
	errorMessage,
	nonNullRecord,
	stringFromPayload,
} from "./runtime-shared";
import {
	homeDelegationCompletionContent,
	homeDelegationVerdictMetadata,
	HomeDelegationProofMetadata,
} from "./run-store-content";
import { insertKernelRuntimeEvent } from "./kernel-event-writes";
import { asyncCompletionAssistantMessageId } from "./kernel-event-rows";

/**
 * Read the caller-supplied output schema off a run row's opaque `metadata`
 * JSON column, defensively — `metadata.delegationWorkOrder.outputSchema` (see
 * `buildDelegationWorkOrder` in delegation-work-order.ts, which is the only
 * writer of this key). Any shape mismatch (missing, wrong type, historical
 * row predating this feature) resolves to `null`, matching every other
 * defensive metadata read in this file.
 */
function delegationWorkOrderOutputSchema(
	metadata: unknown,
): Record<string, unknown> | null {
	const workOrder = nonNullRecord(nonNullRecord(metadata)?.delegationWorkOrder);
	const outputSchema = workOrder?.outputSchema;
	return outputSchema &&
		typeof outputSchema === "object" &&
		!Array.isArray(outputSchema)
		? (outputSchema as Record<string, unknown>)
		: null;
}

/**
 * Read the child run's full transcript and synthesize it via one bounded LLM
 * pass. Returns the synthesized string or null (any error → null; never throws).
 * Only called when the run is completed.
 */
async function readAndSynthesizeChildRunResult(
	context: BaseContext,
	input: {
		tediId: string;
		runId: string;
		organizationId: string;
	},
): Promise<string | null> {
	try {
		const fullResult = await readChildRunFullResult(context, input);
		if (!fullResult) return null;
		const gatewayContext = {
			organizationId: input.organizationId,
			runId: input.runId,
			source: "child_run_synthesis",
		};
		const model = await configuredKernelRouteModel(
			context.env as unknown as KernelEnv,
			gatewayContext,
		);
		if (!model) return null;
		const { tracedAi } = await import("../../../lib/traced-ai");
		const abortController = new AbortController();
		const timeoutId = setTimeout(() => abortController.abort(), 15_000);
		try {
			const synthResult = await tracedAi.generateText({
				model: model.model,
				maxRetries: 0,
				instructions: DELEGATION_SYNTHESIS_SYSTEM_PROMPT,
				runtimeContext: kernelSpanContext(gatewayContext),
				telemetry: { functionId: "kernel.child_run_synthesis" },
				messages: [{ role: "user", content: fullResult }],
				maxOutputTokens: 1200,
				abortSignal: abortController.signal,
			});
			return synthResult.text?.trim() || null;
		} finally {
			clearTimeout(timeoutId);
		}
	} catch (error) {
		console.warn("[kernelRuntime] readAndSynthesizeChildRunResult failed", {
			error: errorMessage(error),
			tediId: input.tediId,
			runId: input.runId,
		});
		return null;
	}
}

/**
 * Emit an INTERMEDIATE delegation-progress event when a non-terminal child
 * advance is reconciled onto the parent run row, so the Home work card reflects
 * live progress (running/streaming + the child's latest evidence preview)
 * instead of jumping straight from queued to the terminal completion message.
 *
 * Emitted as a `message.delta` runtime event (not a `message.completed`
 * assistant message), so it feeds the work-card/event timeline without
 * polluting the Home chat transcript — `isHomeMessageEvent` only surfaces
 * received/completed messages. Idempotent: the event id is keyed by the child's
 * `latestEventAt`, so repeated reconcile polls over the same child event
 * collapse to one row. Fail-soft: a progress insert never breaks reconciliation.
 */
export async function recordHomeDelegationProgressMessage(
	context: BaseContext,
	input: {
		createdAt: string;
		latestEventAt: string | null;
		latestEventKind: TediRuntimeEventKind | undefined;
		preview: string | null;
		row: KernelRuntimeRun;
		run: HomeRun;
	},
): Promise<void> {
	if (!input.row.delegatedTediId || !input.row.childRunId) return;
	// Only surface genuinely-active progress; a queued/needs-approval child with
	// no work advance yet carries no evidence worth a timeline event. The HomeRun
	// status collapses streaming→running, so "running" is the active gate.
	if (input.run.status !== "running") return;
	// The richer child sub-state (running vs streaming) lives in run metadata.
	const childRunStatus =
		stringFromPayload(nonNullRecord(input.run.metadata)?.childRunStatus) ??
		input.run.status;
	try {
		await insertKernelRuntimeEvent(context, {
			id: homeRuntimeEventId({
				organizationId: input.row.organizationId,
				kind: "message.delta",
				conversationId: input.row.conversationId,
				runId: input.row.id,
				childRunId: input.row.childRunId,
				suffix: `progress:${input.latestEventAt ?? input.createdAt}`,
			}),
			organizationId: input.row.organizationId,
			kind: "message.delta",
			conversationId: input.row.conversationId,
			runId: input.row.id,
			delegatedTediId: input.row.delegatedTediId,
			childRunId: input.row.childRunId,
			delta: input.preview ?? undefined,
			payload: {
				role: "assistant",
				channel: "home",
				content: input.preview ?? "",
				metadata: {
					asyncProgress: true,
					childRunId: input.row.childRunId,
					childRunLatestEventAt: input.latestEventAt,
					childRunLatestEventKind: input.latestEventKind ?? null,
					childRunPreview: input.preview,
					childRunStatus,
					delegatedTediId: input.row.delegatedTediId,
					homeRunId: input.row.id,
					homeSubject: true,
					progress: input.run.progress ?? null,
					source: "kernelRuntime.delegationProgress",
				},
			},
			runtimeMetadata: {
				asyncProgress: true,
				childRunId: input.row.childRunId,
				childRunLatestEventAt: input.latestEventAt,
				childRunLatestEventKind: input.latestEventKind ?? null,
				childRunStatus,
				delegatedTediId: input.row.delegatedTediId,
				source: "kernelRuntime.delegationProgress",
			},
			createdAt: input.createdAt,
		});
	} catch (error) {
		console.warn("[kernelRuntime] async progress event insert failed", {
			error: errorMessage(error),
			runId: input.row.id,
			childRunId: input.row.childRunId,
		});
	}
}

/**
 * Deterministic event id for the async-completion `message.completed` event —
 * single source of truth shared by the writer
 * ({@link recordHomeDelegationCompletionMessage}) and the completion repair gate.
 */
export function homeDelegationCompletionEventId(row: KernelRuntimeRun): string {
	return homeRuntimeEventId({
		organizationId: row.organizationId,
		kind: "message.completed",
		conversationId: row.conversationId,
		runId: row.id,
		suffix: "delegation-completion",
	});
}

export async function recordHomeDelegationCompletionMessage(
	context: BaseContext,
	input: {
		createdAt: string;
		disposition?: DelegationAttemptResult | null;
		latestEventAt: string | null;
		latestEventKind: TediRuntimeEventKind | undefined;
		preview: string | null;
		row: KernelRuntimeRun;
		run: HomeRun;
	},
): Promise<void> {
	if (!input.row.delegatedTediId || !input.row.childRunId) return;
	let reconcileRequest: (() => Promise<unknown>) | undefined;
	if (typeof input.row.metadata?.kernelRequestId === "string") {
		const { getHomeKernelRequest } =
			await import("@tedix/db/queries/kernel-requests");
		const request = await getHomeKernelRequest(
			context.db,
			input.row.organizationId,
			input.row.id,
		);
		if (!request)
			throw baseErrorConstructors.CONFLICT({
				message: "Durable request ownership unavailable",
			});
		const { readKernelRequestPolicy, reconcileHomeKernelRequest } =
			await import("../../../kernel/request-home-source");
		const policy = await readKernelRequestPolicy(
			context,
			input.row.organizationId,
		);
		if (policy)
			reconcileRequest = () =>
				reconcileHomeKernelRequest(context, request, policy);
	}
	const messageId = asyncCompletionAssistantMessageId(input.row.id);
	// Relay-first (harness contract): the child's final assistant message IS
	// the return value — deliver it verbatim, exactly like a subagent tool
	// result. The child's own closing message is already operator-shaped; a
	// detached LLM pass over its transcript never sees the operator's question
	// and can role-play instead of reporting. Fail-soft (retry-backed inside
	// the child reads): a still-failing read yields null → synthesis/preview.
	const finalResult = await readChildRunFinalAssistantResult(context, {
		tediId: input.row.delegatedTediId,
		runId: input.row.childRunId,
		organizationId: input.row.organizationId,
	});
	const finalMessage = finalResult.content;
	const stop = delegatedStopFromSummary(nonNullRecord(input.run.metadata));
	// The engineer-facing part of the child's report stays out of the chat
	// body and rides as message metadata (the child's own event row keeps the
	// full text).
	const technicalReport = extractTechnicalReport(finalMessage);
	// A blocked child reaches Home as data: the classifier's blocker, or the
	// declared/plainly carried one on the final message when the summary
	// predates the classification.
	const blocker =
		stop?.blocker ??
		(finalMessage
			? parseDelegationBlocker(stripSyntheticMarkers(finalMessage))
			: null);
	// Home consumes the settlement's recovery hint once per delegation: it
	// re-routes to a tedi that has the capability, retries a transient fault
	// once, or asks the person exactly one question. The completion event id is
	// deterministic, so an already-recorded completion means the decision was
	// already taken; repeated reads must not dispatch again.
	let recovery: BlockerRecoveryResult | null = null;
	if (
		blocker &&
		(input.run.status === "failed" || input.run.status === "completed") &&
		!(await homeDelegationCompletionExists(context, input.row))
	) {
		recovery = await recoverBlockedDelegation(context, {
			blocker,
			disposition: input.disposition ?? null,
			row: input.row,
			run: input.run,
			tediName: await delegatedTediName(context, input.row),
			workItemId: await resolveDelegationWorkItemId(context, input.row).catch(
				() => null,
			),
		});
	}
	if (recovery && recovery.decision.action !== "ask") {
		// The Home run row now points at the new child; its completion message
		// is written when that child ends. The person reads one hand-off line.
		await recordHomeDelegationHandoffMessage(context, {
			content: recovery.message,
			createdAt: input.createdAt,
			metadata: {
				delegationBlocker: blocker,
				delegationRecovery: recovery.decision,
				...(technicalReport
					? { delegationTechnicalReport: technicalReport }
					: {}),
			},
			previousChildRunId: input.row.childRunId,
			row: input.row,
		});
		return;
	}
	// Synthesis is the FALLBACK, not a rewrite: only when the child completed
	// WITHOUT a final assistant message (tool-only evidence), interpret the full
	// transcript via one bounded LLM pass. Fail-soft — null → the preview-based
	// content.
	const synthesized =
		!finalMessage && !blocker && input.run.status === "completed"
			? await readAndSynthesizeChildRunResult(context, {
					tediId: input.row.delegatedTediId,
					runId: input.row.childRunId,
					organizationId: input.row.organizationId,
				})
			: null;
	const content = recovery
		? recovery.message
		: homeDelegationCompletionContent({
				preview: input.preview,
				synthesized,
				finalMessage,
				status: input.run.status,
				stop: blocker && stop ? { ...stop, blocker } : stop,
			});
	// One delegation = one row. With NEITHER a relayed child answer NOR a
	// synthesis, `homeDelegationCompletionContent` returns a template over
	// (`status`, `preview`) — "The delegated tedi assignment was canceled.
	// Latest evidence: …" and its siblings. Both inputs are already rendered by
	// the delegation receipt (humanized status label + clamped preview), so the
	// turn restates the adjacent row and nothing else. Structural, not textual:
	// the moment the child returns a real closing message (or synthesis produces
	// one) this is unstamped, because that message IS the delegation's return
	// value and must render in full.
	//
	// The proof verdict is the third exception: it discloses that the Work-Item
	// proof gate rejected a completion the transcript would otherwise call
	// finished. The receipt carries no proof verdict, so a turn carrying that
	// verdict (as `metadata.delegationProof`) is not a restatement and keeps
	// rendering so the chip has a row to sit on.
	const verdictMetadata = homeDelegationVerdictMetadata({
		disposition: input.disposition,
		outputSchema: delegationWorkOrderOutputSchema(input.row.metadata),
		status: input.run.status,
		validatedContent: synthesized ?? finalMessage ?? null,
	});
	const statusOnlyNarration =
		!synthesized && !finalMessage && !verdictMetadata.delegationProof;
	let completionRecorded = false;
	try {
		const outcomeKind = subagentOutcomeEventKind(input.run.status);
		if (outcomeKind) {
			await insertKernelRuntimeEvent(context, {
				id: homeRuntimeEventId({
					organizationId: input.row.organizationId,
					kind: outcomeKind,
					conversationId: input.row.conversationId,
					runId: input.row.id,
					childRunId: input.row.childRunId,
				}),
				organizationId: input.row.organizationId,
				kind: outcomeKind,
				conversationId: input.row.conversationId,
				runId: input.row.id,
				delegatedTediId: input.row.delegatedTediId,
				childRunId: input.row.childRunId,
				payload: {
					childRunId: input.row.childRunId,
					childRunLatestEventAt: input.latestEventAt,
					childRunLatestEventKind: input.latestEventKind ?? null,
					childRunPreview: input.preview,
					childRunStatus: input.run.status,
					delegatedTediId: input.row.delegatedTediId,
					homeRunId: input.row.id,
					progress: input.run.progress ?? null,
					source: "kernelRuntime.delegationCompletion",
				},
				runtimeMetadata: {
					childRunStatus: input.run.status,
					source: "kernelRuntime.delegationCompletion",
				},
				createdAt: input.createdAt,
			});
		}
		await insertKernelRuntimeEvent(context, {
			id: homeDelegationCompletionEventId(input.row),
			organizationId: input.row.organizationId,
			kind: "message.completed",
			conversationId: input.row.conversationId,
			runId: input.row.id,
			messageId,
			delegatedTediId: input.row.delegatedTediId,
			childRunId: input.row.childRunId,
			payload: {
				role: "assistant",
				content,
				channel: "home",
				metadata: {
					asyncCompletion: true,
					childRunId: input.row.childRunId,
					childRunLatestEventAt: input.latestEventAt,
					childRunLatestEventKind: input.latestEventKind ?? null,
					childRunPreview: input.preview,
					childRunStatus: input.run.status,
					delegatedTediId: input.row.delegatedTediId,
					homeRunId: input.row.id,
					homeSubject: true,
					progress: input.run.progress ?? null,
					source: "kernelRuntime.delegationCompletion",
					...(finalResult.widgets.length > 0
						? {
								delegatedResult: {
									version: 1,
									widgets: finalResult.widgets,
								},
							}
						: {}),
					...verdictMetadata,
					...(blocker ? { delegationBlocker: blocker } : {}),
					...(recovery ? { delegationRecovery: recovery.decision } : {}),
					...(technicalReport
						? { delegationTechnicalReport: technicalReport }
						: {}),
					...(statusOnlyNarration
						? homeNarrationMetadata("delegation_status_only")
						: {}),
				},
			},
			runtimeMetadata: {
				asyncCompletion: true,
				childRunId: input.row.childRunId,
				childRunLatestEventAt: input.latestEventAt,
				childRunLatestEventKind: input.latestEventKind ?? null,
				childRunStatus: input.run.status,
				delegatedTediId: input.row.delegatedTediId,
				source: "kernelRuntime.delegationCompletion",
			},
			createdAt: input.createdAt,
		});
		completionRecorded = true;
	} catch (error) {
		console.warn("[kernelRuntime] async completion message insert failed", {
			error: errorMessage(error),
			runId: input.row.id,
			childRunId: input.row.childRunId,
		});
	}
	// The reply is the acknowledgment. Reconcile after it is durable rather
	// than polling for the event we are about to write on the next cron tick.
	if (completionRecorded) await reconcileRequest?.();
	if (verdictMetadata.delegationProof) {
		await stampHomeRunDelegationProof(context, {
			row: input.row,
			run: input.run,
			delegationProof: verdictMetadata.delegationProof,
			updatedAt: input.createdAt,
		});
	}
}

/** Whether this run's deterministic completion message is already recorded. */
async function homeDelegationCompletionExists(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<boolean> {
	try {
		const [existing] = await listKernelRuntimeEvents(context.db, {
			id: homeDelegationCompletionEventId(row),
			organizationId: row.organizationId,
			limit: 1,
		});
		return Boolean(existing);
	} catch (error) {
		// Fail-closed for recovery: an unreadable gate must not dispatch twice.
		console.warn("[kernelRuntime] completion-message existence check failed", {
			error: errorMessage(error),
			runId: row.id,
		});
		return true;
	}
}

async function delegatedTediName(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<string> {
	if (!row.delegatedTediId) return "The worker";
	try {
		const tedi = await getTediByIdForOrganization(
			context.db,
			row.delegatedTediId,
			row.organizationId,
		);
		return tedi?.name?.trim() || "The worker";
	} catch {
		return "The worker";
	}
}

/**
 * The one line the person reads when Home re-routed or retried a blocked
 * delegation. Its own message id (keyed by the child that was blocked) keeps
 * the deterministic completion slot free for the new child's answer.
 */
async function recordHomeDelegationHandoffMessage(
	context: BaseContext,
	input: {
		content: string;
		createdAt: string;
		metadata: Record<string, unknown>;
		previousChildRunId: string | null;
		row: KernelRuntimeRun;
	},
): Promise<void> {
	const suffix = `blocker-recovery:${input.previousChildRunId ?? "none"}`;
	try {
		await insertKernelRuntimeEvent(context, {
			id: homeRuntimeEventId({
				organizationId: input.row.organizationId,
				kind: "message.completed",
				conversationId: input.row.conversationId,
				runId: input.row.id,
				suffix,
			}),
			organizationId: input.row.organizationId,
			kind: "message.completed",
			conversationId: input.row.conversationId,
			runId: input.row.id,
			messageId: `${input.row.id}:${suffix}:assistant`,
			delegatedTediId: input.row.delegatedTediId ?? undefined,
			childRunId: input.previousChildRunId ?? undefined,
			payload: {
				role: "assistant",
				content: input.content,
				channel: "home",
				metadata: {
					asyncCompletion: true,
					childRunId: input.previousChildRunId,
					delegatedTediId: input.row.delegatedTediId,
					homeRunId: input.row.id,
					homeSubject: true,
					source: "kernelRuntime.delegationBlockerRecovery",
					...input.metadata,
				},
			},
			runtimeMetadata: {
				asyncCompletion: true,
				childRunId: input.previousChildRunId,
				delegatedTediId: input.row.delegatedTediId,
				source: "kernelRuntime.delegationBlockerRecovery",
			},
			createdAt: input.createdAt,
		});
	} catch (error) {
		console.warn("[kernelRuntime] blocker hand-off message insert failed", {
			error: errorMessage(error),
			runId: input.row.id,
		});
	}
}

/**
 * Mirror the proof chip onto the parent Home run row's metadata
 * (`metadata.delegationProof`) so the delegation receipt / run card can render
 * it without scanning the transcript. Idempotent: skipped when the row already
 * carries an identical chip. Fail-soft.
 */
async function stampHomeRunDelegationProof(
	context: BaseContext,
	input: {
		row: KernelRuntimeRun;
		run: HomeRun;
		delegationProof: HomeDelegationProofMetadata;
		updatedAt: string;
	},
): Promise<void> {
	const current =
		nonNullRecord(input.run.metadata) ??
		nonNullRecord(input.row.metadata) ??
		{};
	const existing = nonNullRecord(current.delegationProof);
	if (
		existing &&
		existing.verdict === input.delegationProof.verdict &&
		existing.reason === input.delegationProof.reason
	) {
		return;
	}
	try {
		await updateKernelRuntimeRunForOrg(context.db, {
			id: input.row.id,
			organizationId: input.row.organizationId,
			patch: {
				updatedAt: input.updatedAt,
				metadata: toJsonRecord({
					...current,
					delegationProof: input.delegationProof,
				}),
			},
		});
	} catch (error) {
		console.warn("[kernelRuntime] delegation proof stamp failed", {
			error: errorMessage(error),
			runId: input.row.id,
		});
	}
}
