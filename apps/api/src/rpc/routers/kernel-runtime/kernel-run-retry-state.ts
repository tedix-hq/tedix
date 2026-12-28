import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { ErrorCodes, createError } from "../../orpc";
import { nonNullRecord } from "../kernel/runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

export function requireRetryableDelegation(existingRun: KernelRuntimeRun) {
	if (existingRun.status !== "failed" && existingRun.status !== "canceled") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Home run ${existingRun.id} is "${existingRun.status}" — only failed or stopped runs can be retried`,
		);
	}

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
		optionalString(storedDelegationWorkOrder.workItemId) ??
		optionalString(existingMetadata.workItemId) ??
		optionalString(nonNullRecord(existingRun.runtimeMetadata)?.workItemId);

	return {
		existingMetadata,
		delegatedTediId,
		storedDelegationWorkOrder,
		workItemId,
	};
}

export function buildRetryMetadata(input: {
	existingRun: KernelRuntimeRun;
	existingMetadata: Record<string, unknown>;
	delegatedTediId: string;
	delegationWorkOrder: Record<string, unknown>;
	workItemId: string | undefined;
	sourceContent: string;
	newRunId: string;
	predictedChildRunId: string;
}) {
	const {
		existingRun,
		existingMetadata,
		delegatedTediId,
		delegationWorkOrder,
		workItemId,
		sourceContent,
		newRunId,
		predictedChildRunId,
	} = input;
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
		...(workItemId ? { workItemId } : {}),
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
		...(workItemId ? { workItemId } : {}),
	};

	return { pickedByPerson, retryMetadata, runtimeMetadata };
}
