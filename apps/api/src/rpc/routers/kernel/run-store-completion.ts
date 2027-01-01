import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { readChildRunFinalAssistantResult } from "./child-run-reads";
import {
	extractTechnicalReport,
	stripSyntheticMarkers,
} from "./delegated-output";
import { delegatedStopFromSummary } from "./delegated-stop-summary";
import { parseDelegationBlocker } from "./delegation-blocker";
import {
	type BlockerRecoveryResult,
	recoverBlockedDelegation,
} from "./delegation-blocker-recovery";
import type { DelegationAttemptResult } from "./delegation-disposition";
import { resolveDelegationWorkItemId } from "./delegation-work-item-link";
import { homeNarrationMetadata } from "./home-narration";
import {
	homeDelegationCompletionContent,
	homeDelegationVerdictMetadata,
	type HomeDelegationProofMetadata,
} from "./run-store-content";
import {
	type HomeDelegationEventSnapshot,
	homeDelegationCompletionEventId,
	persistHomeDelegationCompletionEvents,
	recordHomeDelegationHandoffMessage,
} from "./run-store-delegation-events";
import { readAndSynthesizeChildRunResult } from "./run-store-result-synthesis";
import { errorMessage, nonNullRecord } from "./runtime-shared";

/** Historical rows may have no caller-supplied output schema. */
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

export async function recordHomeDelegationCompletionMessage(
	context: BaseContext,
	input: HomeDelegationEventSnapshot & {
		disposition?: DelegationAttemptResult | null;
	},
): Promise<void> {
	const { row, run } = input;
	const { delegatedTediId, childRunId } = row;
	if (!delegatedTediId || !childRunId) return;
	let reconcileRequest: (() => Promise<unknown>) | undefined;
	if (typeof row.metadata?.kernelRequestId === "string") {
		const { getHomeKernelRequest } =
			await import("@tedix/db/queries/kernel-requests/home");
		const request = await getHomeKernelRequest(
			context.db,
			row.organizationId,
			row.id,
		);
		if (!request)
			throw baseErrorConstructors.CONFLICT({
				message: "Durable request ownership unavailable",
			});
		const [{ readKernelRequestPolicy }, { reconcileHomeKernelRequest }] =
			await Promise.all([
				import("../../../kernel/request-policy"),
				import("../../../kernel/request-home-reconcile"),
			]);
		const policy = await readKernelRequestPolicy(context, row.organizationId);
		if (policy)
			reconcileRequest = () =>
				reconcileHomeKernelRequest(context, request, policy);
	}
	if (input.disposition?.handedToRunner) {
		const completionRecorded = await persistHomeDelegationCompletionEvents(
			context,
			{
				...input,
				childRunId,
				delegatedTediId,
				content: input.disposition.cloudPublishing
					? "The tedi saved its commit. Tedix is checking it in the cloud before publishing, and hands it to a Mac runner if it does not pass."
					: "The tedi saved its commit and handed the Work Item over to a Mac runner for publishing.",
				messageMetadata: { handedToRunner: true },
			},
		);
		if (completionRecorded) await reconcileRequest?.();
		return;
	}
	// The child's final assistant message is the delegation's return value.
	const finalResult = await readChildRunFinalAssistantResult(context, {
		tediId: delegatedTediId,
		runId: childRunId,
		organizationId: row.organizationId,
	});
	const finalMessage = finalResult.content;
	const stop = delegatedStopFromSummary(nonNullRecord(run.metadata));
	// Keep the engineering report in metadata, not in the Home chat body.
	const technicalReport = extractTechnicalReport(finalMessage);
	const blocker =
		stop?.blocker ??
		(finalMessage
			? parseDelegationBlocker(stripSyntheticMarkers(finalMessage))
			: null);
	// An already-recorded completion means the recovery decision was taken.
	let recovery: BlockerRecoveryResult | null = null;
	if (
		blocker &&
		(run.status === "failed" || run.status === "completed") &&
		!(await homeDelegationCompletionExists(context, row))
	) {
		recovery = await recoverBlockedDelegation(context, {
			blocker,
			disposition: input.disposition ?? null,
			row,
			run,
			tediName: await delegatedTediName(context, row),
			workItemId: await resolveDelegationWorkItemId(context, row),
		});
	}
	if (recovery && recovery.decision.action !== "ask") {
		// The Home run points at the new child; only record the handoff here.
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
			previousChildRunId: childRunId,
			row,
		});
		return;
	}
	// Synthesize only completed, tool-only results. A failed synthesis falls
	// back to the preview-based content.
	const synthesized =
		!finalMessage && !blocker && run.status === "completed"
			? await readAndSynthesizeChildRunResult(context, {
					tediId: delegatedTediId,
					runId: childRunId,
					organizationId: row.organizationId,
				})
			: null;
	const answer = recovery
		? recovery.message
		: homeDelegationCompletionContent({
				preview: input.preview,
				synthesized,
				finalMessage,
				status: run.status,
				stop: blocker && stop ? { ...stop, blocker } : stop,
			});
	const earlierTextWorkItemId = input.disposition?.answerForEarlierTaskText
		? await resolveDelegationWorkItemId(context, row)
		: null;
	const content = earlierTextWorkItemId
		? `This answer is for the earlier task text. [Open the task](/work/items/${earlierTextWorkItemId}) to start again or accept the answer as it is.\n\n${answer}`
		: answer;
	const verdictMetadata = homeDelegationVerdictMetadata({
		disposition: input.disposition,
		outputSchema: delegationWorkOrderOutputSchema(row.metadata),
		status: run.status,
		validatedContent: synthesized ?? finalMessage ?? null,
	});
	// The receipt already shows status and preview. Keep replies with actual
	// child output, a proof verdict or a pending review visible as separate
	// chat turns.
	const statusOnlyNarration =
		!synthesized &&
		!finalMessage &&
		!verdictMetadata.delegationProof &&
		!input.disposition?.pendingReview &&
		!input.disposition?.answerForEarlierTaskText;
	const completionRecorded = await persistHomeDelegationCompletionEvents(
		context,
		{
			...input,
			childRunId,
			delegatedTediId,
			content,
			messageMetadata: {
				...(finalResult.widgets.length > 0
					? { delegatedResult: { version: 1, widgets: finalResult.widgets } }
					: {}),
				...(finalMessage && finalResult.ownKeyFallback
					? { ownKeyFallback: finalResult.ownKeyFallback }
					: {}),
				...verdictMetadata,
				...(input.disposition?.pendingReview
					? { pendingWorkReview: input.disposition.pendingReview }
					: {}),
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
	);
	// The reply is the acknowledgment. Reconcile only after it is durable.
	if (completionRecorded) await reconcileRequest?.();
	if (verdictMetadata.delegationProof) {
		await stampHomeRunDelegationProof(context, {
			row,
			run,
			delegationProof: verdictMetadata.delegationProof,
			updatedAt: input.createdAt,
		});
	}
}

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
		// Fail closed: an unreadable recovery gate must not dispatch twice.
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
 * Mirror the proof chip onto the parent Home run so the receipt does not need
 * to scan the transcript. Skip an identical verdict; fail soft on write error.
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
