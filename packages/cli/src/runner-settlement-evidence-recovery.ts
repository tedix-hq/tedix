import { existsSync } from "node:fs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { Receipt } from "./lane-receipts";
import { LaneOutcomeReadError } from "./lane-result";
import type { SettlementHost } from "./runner-settlement-host";

export async function findVerificationEvidence(
	host: SettlementHost,
	receipt: Receipt,
	evidenceRefs?: string[],
): Promise<{ id: string; uri: string } | undefined> {
	let ledger: { data: unknown[] };
	try {
		ledger = await host.call(
			["work", "evidence", receipt.itemId, "--limit", "100"],
			receipt.session,
			receipt.executorKey,
		);
		if (!Array.isArray(ledger?.data))
			throw new Error("Verification evidence ledger is unavailable");
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	const evidence = ledger.data.find(
		(row) =>
			isRecord(row) &&
			row.attemptId === receipt.attemptId &&
			row.kind === "test_report" &&
			row.claimKey === "verification" &&
			typeof row.id === "string" &&
			typeof row.uri === "string" &&
			(evidenceRefs?.includes(row.id) || evidenceRefs?.includes(row.uri)),
	);
	return isRecord(evidence)
		? { id: evidence.id as string, uri: evidence.uri as string }
		: undefined;
}

export async function recoverLandedCommits(
	host: SettlementHost,
	receipt: Receipt,
	path: string,
	lease: { stop: () => void },
): Promise<boolean> {
	// Covers stopped children and lost result files, but only for commits
	// this Attempt landed beyond its base; earlier Work commits on main
	// must not rewrite a failed or cancelled Attempt.
	let landed: string[] = [];
	if (receipt.baseCommit) {
		try {
			lease.stop();
			lease.stop = host.leases.keepLease(receipt);
			// A vanished run checkout cannot run git fetch; origin/main is
			// shared with the dispatcher's source repository.
			const workCommitsRepo =
				receipt.repo && existsSync(receipt.repo)
					? receipt.repo
					: (receipt.sourceRepo ?? host.options.repo);
			landed = await host.deps.workCommits(
				workCommitsRepo,
				receipt.itemId,
				receipt.baseCommit,
			);
		} catch (error) {
			host.log("settlement-proof-deferred", receipt.itemId, String(error));
			host.save(path, receipt);
			lease.stop();
			host.leases.bridgeProofRetry(receipt);
			return false;
		}
	}
	if (landed.length) {
		receipt.commits = landed;
		receipt.outcome = "landed_unverified";
		delete receipt.localBranchProof;
		delete receipt.skillRevisionProof;
		delete receipt.runtimeAppProof;
		delete receipt.existingProof;
		delete receipt.repositoryProof;
		delete receipt.existingCommitsProven;
		receipt.note =
			`Work commits are on origin/main (${landed.join(", ")}); accepted outcome still requires verification. ${receipt.note ?? ""}`.slice(
				0,
				1800,
			);
	}
	return true;
}
