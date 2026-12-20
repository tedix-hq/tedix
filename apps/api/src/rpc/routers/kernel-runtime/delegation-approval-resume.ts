import { ExecutionRequirementSchema } from "@tedix/api-contract/schemas/execution-requirement";
import { workstationDispatchIdentity } from "../kernel/workstation-dispatch-identity";
import type { RespondHomeApprovalInput } from "@tedix/api-contract/schemas/kernel-run-control";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	claimApprovedHomeDelegationResume,
	type ApprovedHomeDelegationApprovalEventSet,
} from "@tedix/db/queries/kernel-home-delegation-resume-claim";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { deriveWorkItemReadiness } from "@tedix/db/queries/work-items/readiness";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import {
	nonNullRecord,
	predictAgentRunId,
	nowIso,
} from "../kernel/runtime-shared";
import {
	canonical,
	delegationApprovalEventSetDigest,
	delegationApprovalScopeDigest,
	recordedDelegationApprovalScope,
	refused,
} from "./delegation-approval-scope";

export {
	delegationApprovalEventSetDigest,
	delegationApprovalScopeDigest,
	recordedDelegationApprovalScope,
} from "./delegation-approval-scope";

type ResumeInput = Extract<RespondHomeApprovalInput, { resumeOnly: true }>;

export async function resumeRecordedHomeDelegationApproval(
	context: BaseContext,
	input: ResumeInput,
	run: KernelRuntimeRun,
) {
	const now = nowIso();
	const events = await listKernelRuntimeEvents(context.db, {
		organizationId: run.organizationId,
		conversationId: run.conversationId,
		runId: run.id,
		kind: "approval.resolved",
		order: "desc",
		limit: input.approvalEventSet ? 9 : 2,
	});
	let approvalEventSet: ApprovedHomeDelegationApprovalEventSet | undefined;
	if (input.approvalEventSet) {
		const ordered = [...events].sort((a, b) => {
			if (a.createdAt !== b.createdAt)
				return a.createdAt < b.createdAt ? -1 : 1;
			return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
		});
		if (
			ordered.length < 2 ||
			ordered.length > 8 ||
			canonical(ordered.map((event) => event.id)) !==
				canonical(input.approvalEventSet.eventIds) ||
			new Set(ordered.map((event) => event.id)).size !== ordered.length ||
			ordered.at(-1)?.id !== input.approvalEventId
		)
			return refused(
				"approval event set is incomplete, reordered or superseded",
			);
		const payload = canonical(ordered[0]!.payload);
		for (const event of ordered) {
			recordedDelegationApprovalScope(run, event, now);
			if (canonical(event.payload) !== payload)
				return refused("approval event payloads differ");
		}
		const originalExpiresAt = nonNullRecord(
			nonNullRecord(run.metadata)?.homeDelegation,
		)?.expiresAt;
		if (typeof originalExpiresAt !== "string")
			return refused("the original approval hold is unavailable");
		approvalEventSet = {
			digest: input.approvalEventSet.digest,
			originalExpiresAt,
			events: ordered,
		};
		if (
			new TextEncoder().encode(JSON.stringify(approvalEventSet)).byteLength >
			256 * 1024
		)
			return refused("approval event set exceeds the retained proof limit");
		const digest = await delegationApprovalEventSetDigest({
			events: ordered,
			originalExpiresAt,
		});
		if (digest !== approvalEventSet.digest)
			return refused("approval event set digest differs");
	} else if (events.length !== 1 || events[0]!.id !== input.approvalEventId)
		return refused("receipt is absent, superseded or ambiguous");
	const event = approvalEventSet?.events.at(-1) ?? events[0]!;
	const scope = recordedDelegationApprovalScope(run, event, now);
	const execution = ExecutionRequirementSchema.safeParse(
		scope.workOrder.executionRequirement,
	);
	if (!execution.success || !execution.data.satisfiable)
		return refused("recorded execution surface is unavailable");
	const expectedChildRunId =
		execution.data.surface === "workstation"
			? workstationDispatchIdentity({
					homeRunId: run.id,
					target: { id: scope.targetTediId },
				}).runtimeRunId
			: predictAgentRunId({
					clientRequestId: `${run.id}:approved:${scope.targetTediId}`,
					tediId: scope.targetTediId,
				});
	const work = await getWorkItemById(
		context.db,
		scope.workItemId,
		run.organizationId,
	);
	if (
		!work ||
		work.orgId !== run.organizationId ||
		work.disposition !== "accepted" ||
		work.version !== input.expectedWorkItemVersion
	)
		return refused(
			"current Work version differs from the requested continuation",
		);
	const scopeDigest = await delegationApprovalScopeDigest({
		organizationId: run.organizationId,
		runId: run.id,
		conversationId: run.conversationId,
		targetTediId: scope.targetTediId,
		workItemId: work.id,
		workOrder: scope.workOrder,
	});
	const marker = nonNullRecord(
		nonNullRecord(run.metadata)?.homeDelegationResume,
	);
	if (marker) {
		const initialObservation = nonNullRecord(marker.observation);
		const lateObservation = nonNullRecord(marker.lateObservation);
		const observation =
			initialObservation?.outcome === "unknown" &&
			lateObservation?.outcome === "acknowledged"
				? lateObservation
				: initialObservation;
		if (
			marker.approvalEventId === event.id &&
			canonical(marker.approvalEventSet ?? null) ===
				canonical(approvalEventSet ?? null) &&
			marker.phase === "observed" &&
			observation?.outcome === "acknowledged" &&
			marker.scopeDigest === scopeDigest &&
			typeof observation.observedChildRunId === "string" &&
			observation.observedChildRunId === marker.expectedChildRunId &&
			marker.expectedChildRunId === expectedChildRunId &&
			(run.childRunId === observation.observedChildRunId ||
				(run.status === "canceled" && run.childRunId === null)) &&
			marker.workItemId === scope.workItemId &&
			marker.workItemVersion === input.expectedWorkItemVersion &&
			(run.delegatedTediId === scope.targetTediId ||
				(run.status === "canceled" && run.delegatedTediId === null))
		)
			return { run: normalizeHomeRunRecord(run), assignments: [] };
		return refused(
			"an earlier continuation may already have effects; inspect its recorded result",
		);
	}
	if (
		run.status !== "requires_approval" ||
		run.updatedAt !== event.createdAt ||
		run.childRunId ||
		run.delegatedTediId ||
		run.childConversationId ||
		nonNullRecord(run.metadata)?.homeApprovedDispatch ||
		nonNullRecord(nonNullRecord(run.metadata)?.homeDelegation)?.resolutionStatus
	)
		return refused("the run changed after its recorded approval");
	const readiness = await deriveWorkItemReadiness(context.db, {
		orgId: run.organizationId,
		workItemId: work.id,
		derivedAt: now,
	});
	if (!readiness.ready)
		return refused(`current Work admission is blocked (${readiness.state})`);
	const claimId = crypto.randomUUID();
	const claimed = await claimApprovedHomeDelegationResume(context.db, {
		organizationId: run.organizationId,
		runId: run.id,
		conversationId: run.conversationId,
		expectedUpdatedAt: run.updatedAt,
		expectedLatestEventAt: run.latestEventAt,
		expectedMetadata: toJsonRecord(run.metadata),
		approvalEventId: event.id,
		approvalResolvedAt: event.createdAt,
		approvalEventSet,
		targetTediId: scope.targetTediId,
		expectedChildRunId,
		workItemId: work.id,
		workItemVersion: work.version,
		admissionSpecRevision: work.admissionSpecRevision,
		scopeDigest,
		now,
		claimId,
	});
	if (!claimed)
		return refused(
			"another decision, cancellation or Work change won the continuation claim",
		);
	const { respondKernelDelegationRecommendationApprovalCore } =
		await import("./delegation-recommendation-approval");
	return respondKernelDelegationRecommendationApprovalCore(context, {
		decision: "approve",
		organizationId: run.organizationId,
		run: claimed,
		approvedWorkItemId: work.id,
		recordedApproval: {
			claimId,
			eventId: event.id,
			resolvedAt: event.createdAt,
			workOrder: scope.workOrder,
			resolvedBy: nonNullRecord(scope.resolvedBy) ?? null,
			resolution:
				typeof nonNullRecord(event.payload)?.resolution === "string"
					? (nonNullRecord(event.payload)!.resolution as string)
					: null,
		},
	});
}
