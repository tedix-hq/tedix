import type { HomeRunTrace } from "@tedix/api-contract/schemas/kernel-run-trace";
import { traceBundleId } from "@tedix/context-core/harness-version";
import {
	listHomeRunWakeReceipts,
	listHomeRunWorkstationReferences,
} from "@tedix/db/queries/kernel-home-run-trace";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { listHarnessSubjectTraceBundles } from "../../../services/harness-persistence";
import { traceBundleBodyPlane } from "../../../services/trace-bundle-archive";
import type { BaseContext } from "../../orpc";
import { readOptionalHomePlanFromRun } from "./home-plan";
import {
	evaluateHomeRunConvergenceHealth,
	isTerminalHomeRunTraceBranchStatus,
} from "./home-run-health";
import {
	homeRunTraceBranchRefs,
	readHomeRunTraceBranch,
} from "./home-run-trace-branches";
import { elapsedMs, homeRunTraceLatency } from "./home-run-trace-latency";
import {
	readHomeRunTraceAuditReferences,
	readHomeRunTraceRequest,
	readHomeRunTraceSynthesis,
} from "./home-run-trace-readers";
import { nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

const PARENT_EVENT_LIMIT = 500;
const BRANCH_LIMIT = 20;

function uniqueStrings(values: readonly string[]): string[] {
	return [...new Set(values)];
}

/** Cancellation intentionally terminates convergence without a synthesis wake. */
export function homeRunTraceRequiresSynthesis(input: {
	branchCount: number;
	status: string;
}): boolean {
	return (
		input.branchCount > 0 &&
		(input.status === "completed" || input.status === "failed")
	);
}

/** A canceled parent deliberately abandons queued wake work. */
export function homeRunTraceWakeIsPending(input: {
	ackedAt: string | null;
	parentStatus: string;
}): boolean {
	return input.parentStatus !== "canceled" && input.ackedAt === null;
}

/** Assemble a bounded reference graph; canonical payloads remain in their owning ledgers. */
export async function assembleHomeRunTrace(
	context: BaseContext,
	row: KernelRuntimeRun,
	assembledAt = new Date().toISOString(),
): Promise<HomeRunTrace> {
	const request = await readHomeRunTraceRequest(context, row);
	const plan = readOptionalHomePlanFromRun(row);
	const allBranchRefs = homeRunTraceBranchRefs(row);
	const branchRefs = allBranchRefs.slice(0, BRANCH_LIMIT);
	const parentEventsPromise = listKernelRuntimeEvents(context.db, {
		organizationId: row.organizationId,
		runId: row.id,
		order: "asc",
		limit: PARENT_EVENT_LIMIT,
	});
	const branchesPromise = Promise.all(
		branchRefs.map((ref) => readHomeRunTraceBranch(context, row, ref)),
	);
	const childRunIds = branchRefs.map((ref) => ref.childRunId);
	const auditPromise = readHomeRunTraceAuditReferences(context, row, {
		childRunIds,
		assembledAt,
		branchLimit: BRANCH_LIMIT,
	});
	const wakePromise = listHomeRunWakeReceipts(context.db, {
		organizationId: row.organizationId,
		childRunIds,
		limit: BRANCH_LIMIT * 4,
	});
	const synthesisPromise = readHomeRunTraceSynthesis(context, row, {
		childRunIds,
		hasHomePlan: plan !== null,
	});
	const anchorPromise = listHarnessSubjectTraceBundles(
		context.env.TEDI_R2_BUCKET,
		context.db,
		{
			subjectKind: "kernel",
			subjectId: `kernel:${row.organizationId}`,
			bodyPlane: traceBundleBodyPlane(context.env, row.organizationId),
			runId: row.id,
			limit: 1,
		},
	);
	const workstationReferencesPromise = listHomeRunWorkstationReferences(
		context.db,
		{
			organizationId: row.organizationId,
			kernelRunId: row.id,
			limit: BRANCH_LIMIT * 4,
		},
	);

	const [
		parentEvents,
		rawBranches,
		wakeRows,
		synthesis,
		anchors,
		boundedAuditRows,
		workstationReferences,
	] = await Promise.all([
		parentEventsPromise,
		branchesPromise,
		wakePromise,
		synthesisPromise,
		anchorPromise,
		auditPromise,
		workstationReferencesPromise,
	]);
	const auditIdsByTrace = new Map<string, string[]>();
	const auditRows = boundedAuditRows?.rows ?? [];
	for (const audit of auditRows) {
		if (!audit.traceId) continue;
		const ids = auditIdsByTrace.get(audit.traceId) ?? [];
		ids.push(audit.id);
		auditIdsByTrace.set(audit.traceId, ids);
	}
	const branches = rawBranches.map((branch) => ({
		...branch,
		auditEventIds: auditIdsByTrace.get(branch.childRunId) ?? [],
	}));
	const gaps: string[] = [];
	const terminalParent =
		row.status === "completed" ||
		row.status === "failed" ||
		row.status === "canceled";
	if (!terminalParent) gaps.push("parent_not_terminal");
	if (boundedAuditRows === null) gaps.push("audit_bounds_invalid");
	if (boundedAuditRows?.truncated) gaps.push("audit_events_truncated");
	if (parentEvents.length === 0) gaps.push("parent_events_missing");
	if (parentEvents.length >= PARENT_EVENT_LIMIT)
		gaps.push("parent_events_truncated");
	if (allBranchRefs.length > BRANCH_LIMIT) gaps.push("branch_limit_exceeded");
	for (const branch of branches) {
		if (!branch.evidenceAvailable)
			gaps.push(`child_evidence_missing:${branch.childRunId}`);
		if (!isTerminalHomeRunTraceBranchStatus(branch.status))
			gaps.push(`child_not_terminal:${branch.childRunId}`);
		if (branch.truncated)
			gaps.push(`child_evidence_truncated:${branch.childRunId}`);
	}
	for (const wake of wakeRows) {
		if (
			homeRunTraceWakeIsPending({
				ackedAt: wake.ackedAt,
				parentStatus: row.status,
			})
		) {
			gaps.push(`wake_pending:${wake.childRunId}`);
		}
	}
	if (
		homeRunTraceRequiresSynthesis({
			branchCount: branches.length,
			status: row.status,
		}) &&
		synthesis.length === 0
	) {
		gaps.push("final_synthesis_missing");
	}
	const anchor = anchors[0] ?? null;
	const kernelEventIds = uniqueStrings([
		...parentEvents.map((event) => event.id),
		...synthesis.map((item) => item.eventId),
		...(anchor?.eventIds ?? []),
	]);
	const tediEventIds = uniqueStrings(
		branches.flatMap((branch) => branch.eventIds),
	);
	const artifactIds = uniqueStrings([
		...branches.flatMap((branch) => branch.artifactIds),
		...(anchor?.artifactIds ?? []),
	]);
	const latency = homeRunTraceLatency({
		createdAt: row.createdAt,
		completedAt: row.completedAt,
		wakeReceipts: wakeRows,
		synthesis,
	});
	const traceWithoutHealth = {
		version: "home-run-trace.v1",
		organizationId: row.organizationId,
		conversationId: row.conversationId,
		homeRunId: row.id,
		// The converged graph has a stable identity even when the optional harness
		// snapshot was not recorded (notably the deterministic Home-plan path).
		// `sources` still tells callers whether a harness bundle contributed.
		traceBundleId: anchor?.id ?? expectedHomeTraceBundleId(row.id),
		harnessVersionId:
			anchor?.harnessVersionId ??
			optionalString(nonNullRecord(row.metadata)?.harnessVersionId) ??
			null,
		status: row.status,
		parentEventIds: parentEvents.map((event) => event.id),
		branches,
		wakeReceipts: wakeRows.map((wake) => ({
			id: wake.id,
			childRunId: wake.childRunId,
			childStatus: wake.childStatus,
			queuedAt: wake.queuedAt,
			ackedAt: wake.ackedAt,
			queueLatencyMs: elapsedMs(wake.queuedAt, wake.ackedAt),
		})),
		synthesis,
		latency,
		eventIds: {
			kernel: kernelEventIds,
			tedi: tediEventIds,
			audit: uniqueStrings(auditRows.map((event) => event.id)),
		},
		artifactIds,
		assembledAt,
		sources: [
			...(anchor ? (["harness_subject_trace_bundles"] as const) : []),
			"kernel_runtime_events",
			"tedi_runtime_events",
			"tedi_artifacts",
			"kernel_wake_queue",
			...(auditRows.length > 0 ? (["audit_events"] as const) : []),
		],
		request,
	} satisfies Omit<HomeRunTrace, "complete" | "gaps" | "health">;
	const rowMetadata = nonNullRecord(row.metadata);
	const health = evaluateHomeRunConvergenceHealth({
		trace: traceWithoutHealth,
		requiredChildRunIds: plan?.assignments.flatMap((assignment) =>
			assignment.required && assignment.childRunId
				? [assignment.childRunId]
				: [],
		),
		workstationReferences: workstationReferences.map((reference) => ({
			id: reference.id,
			workItemId: reference.workItemId,
			childRunId:
				optionalString(nonNullRecord(reference.metadata)?.childRunId) ?? null,
		})),
		synthesisFailureCount:
			typeof rowMetadata?.synthesisFailureCount === "number"
				? rowMetadata.synthesisFailureCount
				: undefined,
		redriveCount:
			typeof rowMetadata?.redriveCount === "number"
				? rowMetadata.redriveCount
				: undefined,
	});
	for (const finding of health.findings) {
		if (finding.severity !== "error") continue;
		gaps.push(
			`convergence_health:${finding.code}${
				finding.childRunId ? `:${finding.childRunId}` : ""
			}`,
		);
	}
	if (request) {
		if (
			request.snapshot.outcome !== "verified" &&
			request.snapshot.state !== "cancelled"
		)
			gaps.push("request_acceptance_unverified");
		if (request.snapshot.delivery?.status === "pending")
			gaps.push("request_report_unacknowledged");
		if (request.events.length < request.version)
			gaps.push("request_history_truncated");
	}
	const uniqueGaps = uniqueStrings(gaps);
	return {
		...traceWithoutHealth,
		health,
		complete: uniqueGaps.length === 0,
		gaps: uniqueGaps,
	};
}

function expectedHomeTraceBundleId(homeRunId: string): string {
	return traceBundleId(homeRunId);
}
