import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { getWorkAttemptRepositoryAdmission } from "@tedix/db/queries/work-items/attempt-repository";
import { getWorkItemCommentById } from "@tedix/db/queries/work-items/comments";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { nonNullRecord, numberFromPayload } from "../kernel/runtime-shared";
import { delegationTerminalCommentId } from "../kernel/delegation-disposal";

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
			ErrorCodes.CONFLICT,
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
	const proof = nonNullRecord(latest?.metadata) ?? {};
	let earlierText =
		latest?.outcome === "succeeded" && proof.answerForEarlierTaskText === true;
	if (latest?.runtimeState === "expired" && latest.executorType === "tedi") {
		const comment = await getWorkItemCommentById(
			context.db,
			delegationTerminalCommentId(
				workItemId,
				"completed",
				numberFromPayload(proof.retryCount) ?? 0,
			),
			{ orgId: organizationId, workItemId },
		);
		earlierText =
			comment?.authorType === "tedi" &&
			comment.authorId === latest.executorId &&
			comment.metadata?.childRunId === latest.runId &&
			comment.metadata?.answerForEarlierTaskText === true;
	}
	if (canonicalReuse) {
		const interrupted =
			(latest?.outcome === "failed" &&
				["failed", "finished"].includes(latest.runtimeState)) ||
			(latest?.outcome === "expired" && latest.runtimeState === "expired") ||
			(latest?.outcome === "cancelled" && latest.runtimeState === "cancelled");
		if (
			!latest ||
			latest.orgId !== organizationId ||
			latest.workItemId !== workItemId ||
			latest.executorType !== "tedi" ||
			!latest.executorId ||
			(!earlierText && !interrupted) ||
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
			(!earlierText &&
				(admission.workItemVersion !== workItem.version ||
					admission.admissionSpecRevision !== workItem.admissionSpecRevision))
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
		(canonicalReuse || earlierText) &&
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
		earlierText,
		previousTediId,
		snapshot:
			canonicalReuse || earlierText
				? JSON.stringify({
						workItem,
						attempts: attempts.data,
						homeRun,
						admission,
					})
				: null,
	};
}
