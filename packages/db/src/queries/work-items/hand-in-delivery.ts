import { MACHINE_CALL_REF_PREFIX } from "@tedix/api-contract/schemas/machine-constants";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkAttempt } from "../../schema/work-attempts";
import { textOf } from "./review-verification";

/**
 * The exact version of a delivered result: its commits, or the Attempt that
 * delivered it when the result is not code (a document, an operation).
 */
export function resultVersionOf(attempt: WorkAttempt): string {
	const commits = [...deliveredCommits(attempt.metadata)].sort();
	return commits.length
		? `commits ${commits.join(", ")}`
		: `attempt ${attempt.id}`;
}

export function deliveredCommits(
	meta: Record<string, JsonValue> | undefined,
): Set<string> {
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
	const commits = deliveredCommits(meta);
	const lane = isRecord(meta?.laneResult) ? meta.laneResult : {};
	if (commits.size)
		lines.push(`Commits: ${[...commits].slice(0, 10).join(", ")}`);
	const proof = lane.repositoryProof;
	if (
		isRecord(proof) &&
		typeof proof.repository === "string" &&
		typeof proof.runId === "string"
	) {
		let ciRun = `CI run: ${proof.repository} run ${proof.runId}`;
		if (typeof proof.workflowName === "string")
			ciRun += ` (${proof.workflowName})`;
		if (typeof proof.commitSha === "string") ciRun += ` at ${proof.commitSha}`;
		lines.push(ciRun);
	}
	const deployment = isRecord(meta?.repositoryLifecycle)
		? meta.repositoryLifecycle.deployment
		: undefined;
	if (isRecord(deployment) && deployment.status === "deployed")
		lines.push(
			`Deploy: ${String(deployment.surface)} at ${String(deployment.revision)} (${String(deployment.evidenceRef)})`,
		);
	const evidenceRefs = Array.isArray(lane.evidenceRefs)
		? lane.evidenceRefs.filter((ref) => typeof ref === "string").slice(0, 30)
		: [];
	if (evidenceRefs.length)
		lines.push(`Evidence refs: ${evidenceRefs.join(", ")}`);
	if (evidenceRefs.some((ref) => ref.startsWith(MACHINE_CALL_REF_PREFIX)))
		lines.push(
			"Read the cited machine calls with read_machine_call_receipts, giving your Check, your Attempt and the call IDs.",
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
	tedi: attemptTedi(attempt),
});

/** The slug of the tedi that ran this Attempt on a runner. */
function attemptTedi(attempt: WorkAttempt): string | undefined {
	const { routing } = attempt.metadata;
	if (!attempt.externalSessionKey?.startsWith("tedi:") || !isRecord(routing))
		return;
	return textOf(routing.model ?? routing.configuredModel, 200);
}
