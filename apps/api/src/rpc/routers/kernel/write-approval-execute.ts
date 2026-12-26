import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import { recordApprovalExecutionReceipt } from "@tedix/db/queries/approval-simulations";
import {
	saveApprovedKernelWriteResultReference,
	updateKernelRuntimeRunForOrg,
} from "@tedix/db/queries/kernel-run-updates";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { canonicalDigest } from "../../../lib/blueprint-digest";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { persistKernelTurnSettlement } from "./kernel-event-writes";
import {
	errorMessage,
	homeRunProgress,
	nonNullRecord,
	nowIso,
} from "./runtime-shared";
import { executeOwnerSkillCertification } from "./owner-skill-certification";
import type { HomeWriteSettleScope } from "./write-approval-close";
import {
	kernelToolResultRetainer,
	kernelWriteExecutor,
} from "./write-executor-hooks";
import type {
	KernelWriteExecutorTimings,
	WriteExecutorEnv,
} from "./write-executor";
import {
	boundKernelWriteEvidence,
	extractKernelWriteExecutionId,
	kernelOutputReceipt,
	renderKernelWriteReceipt,
} from "./write-receipt";

/**
 * Execute the claimed, approved write and persist its settlement: the
 * receipt, the run's terminal state and the closing runtime events.
 */
export async function executeAndSettleHomeWrite(
	context: BaseContext,
	scope: HomeWriteSettleScope,
	input: {
		holdAfterSettle?: (work: Promise<void>) => void;
		onSettledMessage?: (event: KernelRuntimeEvent) => void;
		onSettledTerminal?: (event: KernelRuntimeEvent) => void;
		approval: TediApprovalRequest;
	},
	claim: {
		admittedMetadata?: Record<string, unknown> & {
			kernelWriteExecutedAt: string;
		};
		claimMetadata: Record<string, unknown>;
		writeClaimedAt: string;
		canonicalInputHash: string;
		delegated: unknown;
		approvedByUserId: string | undefined;
	},
): Promise<"succeeded" | "failed"> {
	const { payload, runMetadata, assistantMessageId, proposalSummary } = scope;
	const {
		admittedMetadata,
		claimMetadata,
		writeClaimedAt,
		canonicalInputHash,
		delegated,
		approvedByUserId,
	} = claim;
	const executeStartedAt = Date.now();
	const executorTimings: KernelWriteExecutorTimings = {};
	const result = await (async () =>
		(await executeOwnerSkillCertification(context, payload)) ??
		(await kernelWriteExecutor()({
			env: context.env as unknown as WriteExecutorEnv,
			payload,
			approvalRequestId: input.approval.id,
			approvedWorkResponderUserId:
				input.approval.resolvedBy === "policy" && !delegated
					? (payload.initiatedByUserId ?? undefined)
					: approvedByUserId
						? (input.approval.resolvedBy ?? undefined)
						: undefined,
			approvedByUserId,
			delegatedApproval: Boolean(delegated),
			timings: executorTimings,
		})))().catch((error) => ({
		ok: false as const,
		error: errorMessage(error),
	}));
	const finishedAt = nowIso();
	const executeEndedAt = Date.now();

	const status = result.ok ? ("completed" as const) : ("failed" as const);
	const progress = homeRunProgress({ eventCount: 0, status });
	const kernelWriteExecutionId = result.ok
		? extractKernelWriteExecutionId(result.data)
		: null;
	const retainedResult = result.ok
		? await kernelToolResultRetainer()({
				db: context.db,
				bucket: context.env.TEDI_R2_BUCKET,
				organizationId: payload.organizationId,
				conversationId: payload.conversationId,
				runId: payload.homeRunId,
				sourceKind: "approved_write",
				sourceId: input.approval.id,
				value: result.data,
				freshSource: true,
			})
		: null;
	const retainMs = Date.now() - executeEndedAt;
	// A terminal event failure can roll back the settlement batch after the
	// provider has executed the write. Save the handle outside that batch.
	if (retainedResult) {
		await saveApprovedKernelWriteResultReference(context.db, {
			id: payload.homeRunId,
			organizationId: payload.organizationId,
			writeClaimedAt,
			reference: { ...retainedResult },
		}).catch((error: unknown) => {
			console.warn("[kernelRuntime] approved write result checkpoint failed", {
				approvalRequestId: input.approval.id,
				exception: safeExceptionTopology(error),
			});
		});
	}
	const evidence = result.ok
		? boundKernelWriteEvidence({
				appSlug: payload.appSlug,
				toolName: payload.toolName,
				args: payload.args,
				data: result.data,
			})
		: null;
	const outputReceipt = result.ok
		? kernelOutputReceipt({ toolName: payload.toolName, data: result.data })
		: null;
	const content = result.ok
		? renderKernelWriteReceipt({
				toolName: payload.toolName,
				appSlug: payload.appSlug,
				connected: payload.connectionBinding !== undefined,
				data: result.data,
			})
		: `Approved write ${payload.toolName} on ${payload.appSlug} failed: ${result.error}`;
	const completedPatch = {
		status,
		...(admittedMetadata ? { outputMessageId: assistantMessageId } : {}),
		progressValue: progress.current,
		progressLabel: progress.label,
		progressDetail: progress.detail,
		latestEventKind: result.ok
			? ("run.completed" as const)
			: ("run.failed" as const),
		latestEventAt: finishedAt,
		preview: content,
		completedAt: finishedAt,
		updatedAt: finishedAt,
		metadata: toJsonRecord({
			...claimMetadata,
			kernelRoute: {
				...nonNullRecord(runMetadata.kernelRoute),
				answer: content,
			},
			kernelEvidence: evidence,
			...(retainedResult ? { kernelToolResultReference: retainedResult } : {}),
			kernelOutputReceipt: outputReceipt,
			...(result.ok && !content.startsWith(`Executed ${payload.toolName} on `)
				? { kernelWriteReceipt: content.slice(0, 600) }
				: {}),
			...(kernelWriteExecutionId ? { kernelWriteExecutionId } : {}),
			...(!result.ok ? { kernelWriteError: result.error } : {}),
			kernelWriteSettleTimings: {
				executeMs: executeEndedAt - executeStartedAt,
				...executorTimings,
				retainMs,
			},
		}),
		outputRevisionId: outputReceipt?.revisionId ?? null,
	};
	const receiptFields = {
		approvalRequestId: input.approval.id,
		canonicalInputHash,
		baselineFenceOutcome: "not_checked" as const,
		...(result.ok
			? {
					outcome: "succeeded" as const,
					observedResult: toJsonRecord({ evidence }),
				}
			: {
					outcome: "failed" as const,
					observedError: {
						code: "provider_write_failed",
						message: result.error.slice(0, 500),
						retryable: false,
					},
				}),
		providerReceiptRefs: [],
		executedAt: finishedAt,
	};
	const approvalReceipt = {
		id: crypto.randomUUID(),
		organizationId: payload.organizationId,
		idempotencyKey: `home-tool-write:${input.approval.id}`,
		recordHash: `sha256:${await canonicalDigest(receiptFields)}`,
		createdAt: finishedAt,
		...receiptFields,
	};
	const eventRuntimeMetadata = {
		source: "kernelRuntime.settleHomeToolWriteApproval",
		approvalRequestId: input.approval.id,
		approvalStatus: "approved",
		...(kernelWriteExecutionId ? { kernelWriteExecutionId } : {}),
	};
	const settled = await persistKernelTurnSettlement(context, {
		holdAfterSettle: input.holdAfterSettle,
		approvalReceipt: admittedMetadata ? approvalReceipt : undefined,
		run: {
			id: payload.homeRunId,
			organizationId: payload.organizationId,
			fromStatus: "running",
			patch: completedPatch,
		},
		events: [
			{
				organizationId: payload.organizationId,
				kind: "message.completed",
				conversationId: payload.conversationId,
				runId: payload.homeRunId,
				messageId: assistantMessageId,
				createdAt: finishedAt,
				payload: {
					role: "assistant",
					content,
					channel: "home",
					metadata: {
						homeSubject: true,
						approvalRequestId: input.approval.id,
						kernelWriteProposal: proposalSummary,
						kernelEvidence: evidence,
						...(retainedResult
							? { kernelToolResultReference: retainedResult }
							: {}),
						...(kernelWriteExecutionId ? { kernelWriteExecutionId } : {}),
						...(!result.ok ? { error: result.error } : {}),
					},
				},
				runtimeMetadata: eventRuntimeMetadata,
			},
			{
				organizationId: payload.organizationId,
				kind: result.ok ? "run.completed" : "run.failed",
				conversationId: payload.conversationId,
				runId: payload.homeRunId,
				messageId: assistantMessageId,
				createdAt: new Date(Date.parse(finishedAt) + 1).toISOString(),
				payload: {
					status,
					approvalRequestId: input.approval.id,
					kernelEvidence: evidence,
					...(kernelWriteExecutionId ? { kernelWriteExecutionId } : {}),
					error: result.ok ? null : result.error,
				},
				runtimeMetadata: eventRuntimeMetadata,
			},
		],
	});
	if (!settled.runTransitioned)
		await updateKernelRuntimeRunForOrg(context.db, {
			id: payload.homeRunId,
			organizationId: payload.organizationId,
			patch: completedPatch,
		});
	if (!admittedMetadata)
		await recordApprovalExecutionReceipt(context.db, approvalReceipt);
	input.onSettledTerminal?.(settled.terminalEvent);
	input.onSettledMessage?.(settled.assistantEvent);
	return result.ok ? "succeeded" : "failed";
}
