import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import type { WorkAttempt } from "../../schema/work-items";
import { textOf } from "@tedix/db/queries/work-items/review-steps";

/**
 * The exact version of a delivered result: its commits, or the Attempt that
 * delivered it when the result is not code (a document, an operation).
 */
export function resultVersionOf(attempt: WorkAttempt): string {
	const commits = [...deliveredCommits(attempt)].sort();
	return commits.length
		? `commits ${commits.join(", ")}`
		: `attempt ${attempt.id}`;
}

function deliveredCommits(attempt: WorkAttempt): Set<string> {
	const meta = attempt.metadata;
	const settlement = WorkAttemptSettlementSchema.safeParse(meta?.settlement);
	const commits = new Set<string>(
		settlement.success ? workSettlementCommits(settlement.data) : [],
	);
	const lane = isRecord(meta?.laneResult) ? meta.laneResult : {};
	if (typeof lane.commitSha === "string") commits.add(lane.commitSha);
	if (Array.isArray(lane.existingCommits))
		for (const sha of lane.existingCommits)
			if (typeof sha === "string") commits.add(sha);
	return commits;
}

/** What the reviewer needs from the original's recorded evidence, so it need not reach for live access. */
export function originalEvidence(attempt: WorkAttempt): string {
	const meta = attempt.metadata;
	const lines: string[] = [];
	const commits = deliveredCommits(attempt);
	const lane = isRecord(meta?.laneResult) ? meta.laneResult : {};
	if (commits.size)
		lines.push(`Commits: ${[...commits].slice(0, 10).join(", ")}`);
	if (isRecord(lane.repositoryProof)) {
		const p = lane.repositoryProof;
		lines.push(
			`CI run: ${String(p.repository)} run ${String(p.runId)} (${String(p.workflowName)}) at ${String(p.commitSha)}`,
		);
	}
	const deployment = isRecord(meta?.repositoryLifecycle)
		? meta.repositoryLifecycle.deployment
		: undefined;
	if (isRecord(deployment) && deployment.status === "deployed")
		lines.push(
			`Deploy: ${String(deployment.surface)} at ${String(deployment.revision)} (${String(deployment.evidenceRef)})`,
		);
	if (Array.isArray(lane.evidenceRefs) && lane.evidenceRefs.length)
		lines.push(
			`Evidence refs: ${lane.evidenceRefs
				.filter((r) => typeof r === "string")
				.slice(0, 30)
				.join(", ")}`,
		);
	const unverified = textOf(lane.unverified, 1000);
	if (unverified)
		lines.push(`Not confirmed by the original run: ${unverified}`);
	return lines.length
		? `\n\nRecorded evidence from the original run:\n${lines.join("\n")}`
		: "";
}

export const sessionOf = (attempt: WorkAttempt) => ({
	sessionId: attempt.executorSessionId,
	sessionKey: attempt.externalSessionKey,
});
