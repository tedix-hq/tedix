import type { HomeRunTraceBranch } from "@tedix/api-contract/schemas/kernel-run-trace";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import type { BaseContext } from "../../orpc";
import {
	type ChildRunEvidenceRows,
	readChildRunEvidenceRows,
} from "./child-run-evidence-rows";
import { summarizeChildRuntimeEvents } from "./child-run-events";
import { workstationProcessOutcomeFromArtifactEvent } from "./child-run-workstation";
import { childRunStatusFromSummary, nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

const CHILD_EVENT_LIMIT = 200;
const CHILD_ARTIFACT_LIMIT = 100;

interface HomeRunTraceBranchRef {
	childRunId: string;
	delegatedTediId: string;
	workItemId: string | null;
}

/** Collect direct-delegation and approved-plan branches without trusting one shape alone. */
export function homeRunTraceBranchRefs(
	row: KernelRuntimeRun,
): HomeRunTraceBranchRef[] {
	const refs: HomeRunTraceBranchRef[] = [];
	const seen = new Set<string>();
	const add = (ref: HomeRunTraceBranchRef): void => {
		const key = `${ref.delegatedTediId}:${ref.childRunId}`;
		if (seen.has(key)) return;
		seen.add(key);
		refs.push(ref);
	};
	const metadata = nonNullRecord(row.metadata);
	const directWorkItemId = optionalString(metadata?.workItemId) ?? null;
	if (row.delegatedTediId && row.childRunId) {
		add({
			delegatedTediId: row.delegatedTediId,
			childRunId: row.childRunId,
			workItemId: directWorkItemId,
		});
	}

	const plan = nonNullRecord(metadata?.homePlan);
	const assignments = Array.isArray(plan?.assignments) ? plan.assignments : [];
	for (const value of assignments) {
		const assignment = nonNullRecord(value);
		const delegatedTediId = optionalString(assignment?.ownerTediId);
		const childRunId = optionalString(assignment?.childRunId);
		if (!delegatedTediId || !childRunId) continue;
		add({
			delegatedTediId,
			childRunId,
			workItemId: optionalString(assignment?.workItemId) ?? null,
		});
	}
	return refs;
}

export function homeRunTraceBranchEvidence(input: {
	ref: HomeRunTraceBranchRef;
	rows: ChildRunEvidenceRows;
}): HomeRunTraceBranch {
	const { artifactRows, eventRows, observedRunIds } = input.rows;
	const summary = summarizeChildRuntimeEvents(eventRows);
	const eventIds = eventRows.map((event) => event.id);
	const terminalEvent = eventRows.find(
		(event) =>
			event.kind === "run.completed" ||
			event.kind === "run.failed" ||
			event.kind === "run.canceled",
	);
	const finalMessage = eventRows.find(
		(event) => event.kind === "message.completed",
	);
	return {
		...input.ref,
		status: childRunStatusFromSummary(summary),
		observedRunIds,
		eventIds,
		auditEventIds: [],
		toolEventIds: eventRows
			.filter((event) => event.kind.startsWith("tool."))
			.map((event) => event.id),
		workstationEventIds: eventRows
			.filter(
				(event) =>
					event.kind.startsWith("workstation.") ||
					workstationProcessOutcomeFromArtifactEvent(event) !== null,
			)
			.map((event) => event.id),
		artifactIds: artifactRows.map((artifact) => artifact.id),
		finalMessageEventId: finalMessage?.id ?? null,
		terminalEventId: terminalEvent?.id ?? null,
		latestEventAt: eventRows[0]?.createdAt ?? null,
		evidenceAvailable: eventRows.length > 0 || artifactRows.length > 0,
		truncated:
			eventRows.length >= CHILD_EVENT_LIMIT ||
			artifactRows.length >= CHILD_ARTIFACT_LIMIT,
	};
}

export async function readHomeRunTraceBranch(
	context: BaseContext,
	row: KernelRuntimeRun,
	ref: HomeRunTraceBranchRef,
): Promise<HomeRunTraceBranch> {
	const rows = await readChildRunEvidenceRows(context, {
		artifactLimit: CHILD_ARTIFACT_LIMIT,
		eventLimit: CHILD_EVENT_LIMIT,
		includeMappedWorkstationRun: true,
		kernelRunId: row.id,
		organizationId: row.organizationId,
		runId: ref.childRunId,
		tediId: ref.delegatedTediId,
	});
	return homeRunTraceBranchEvidence({ ref, rows });
}
