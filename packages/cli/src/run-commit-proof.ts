import { existsSync } from "node:fs";
import type { Receipt } from "./lane-receipts";

/** Let settlement try to land local commits before it verifies commit proof. */
export function queueRunCommitLanding(
	receipt: Receipt,
	{
		exit,
		finalMessage,
		landsSource,
		last,
		providerFault,
		schemaResult,
		stopped,
	}: {
		exit: number;
		finalMessage: string;
		landsSource: boolean;
		last: string;
		providerFault: boolean;
		schemaResult: boolean;
		stopped: boolean;
	},
) {
	const result = receipt.laneResult;
	if (
		landsSource &&
		!stopped &&
		!receipt.interrupted &&
		!receipt.approvalWait &&
		!receipt.limitState?.reason &&
		!providerFault &&
		!receipt.routing?.capacityRefused &&
		// A reviewer decides to publish; its local copy alone says nothing.
		!(
			receipt.reviewsTediCommit &&
			result?.outcome !== "completed" &&
			result?.outcome !== "landed_unverified"
		) &&
		(!result ||
			(result.outcome === "incomplete" &&
				!result.remaining.trimStart().startsWith("Push refused:")) ||
			((result.outcome === "completed" ||
				result.outcome === "landed_unverified") &&
				!result.existingCommits?.length &&
				!result.repositoryProof)) &&
		(exit === 0 ||
			((!schemaResult || !existsSync(last)) &&
				/^(?:(?:Error: )?(?:Codex app-server closed|Claude exited without a result(?:: [^\n]*)?|Native agent disconnected before reporting its result)|No final message)?$/.test(
					finalMessage.trim(),
				)))
	) {
		receipt.missingResultPush = "pending";
	}
}
