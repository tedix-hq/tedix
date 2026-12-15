import { CliReadError } from "./hooks/hook-io";
import type { Receipt } from "./lane-receipts";
import type { WorkRunner } from "./runner-serve";

export type SettlementHost = ReturnType<WorkRunner["settlementHost"]>;

/** Closeout refused because the run has not acknowledged an owner comment. */
export function ownerUpdateRefusal(error: unknown) {
	return (
		error instanceof CliReadError &&
		/acknowledge its owner-update Interactions before closeout/.test(
			error.message,
		)
	);
}

export function settlementKey(receipt: Receipt) {
	// A recovery pass can encounter the receipt while the run is closing.
	// Only join a settlement under the same Work and executor fence.
	return JSON.stringify([
		receipt.itemId,
		receipt.version,
		receipt.attemptId,
		receipt.session,
		receipt.executorKey,
	]);
}

export function settlementNote(receipt: Receipt) {
	let note = receipt.note!;
	const result = receipt.laneResult;
	if (receipt.outcome === "succeeded" && result?.outcome === "review_verdict") {
		switch (result.verdict) {
			case "pass":
				note = ["Check passed.", result.evidence].filter(Boolean).join(" ");
				break;
			case "fail":
				note = ["Check failed.", ...(result.findings ?? [])].join("\n");
				break;
			case "cannot_judge":
				note = ["Check could not judge.", result.missing]
					.filter(Boolean)
					.join(" ");
				break;
		}
	}
	return [
		receipt.failure?.category === "provider_setup"
			? receipt.failure.detail
			: undefined,
		note,
		result?.summary,
		result?.note,
	]
		.filter(Boolean)
		.join("\n");
}

export function settlementOutcome(receipt: Receipt) {
	// Incomplete outcomes and invalid CI declarations settle rejected.
	// Ordinary Work can retry, subject to the failed/rejected streak wait;
	// policy-managed lanes block a rejected verdict on this revision.
	return receipt.outcome === "failed" &&
		(receipt.laneResult?.outcome === "incomplete" ||
			(receipt.laneResult?.outcome === "already_satisfied" &&
				!receipt.laneResult.ciApprovalId))
		? "rejected"
		: receipt.outcome!;
}
