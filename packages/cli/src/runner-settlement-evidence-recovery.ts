import { existsSync } from "node:fs";
import { THEME_COMMIT_EVIDENCE_KIND } from "@tedix/api-contract/schemas/site-versions";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { Receipt } from "./lane-receipts";
import { LaneOutcomeReadError } from "./lane-result";
import type { SettlementHost } from "./runner-settlement-host";

async function attemptEvidence(host: SettlementHost, receipt: Receipt) {
	let ledger: { data: unknown[] };
	try {
		ledger = await host.call(
			["work", "evidence", receipt.itemId, "--limit", "100"],
			receipt.session,
			receipt.executorKey,
		);
		if (!Array.isArray(ledger?.data))
			throw new Error("Work evidence ledger is unavailable");
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	return ledger.data.filter(
		(row): row is Record<string, unknown> & { id: string; uri: string } =>
			isRecord(row) &&
			row.attemptId === receipt.attemptId &&
			typeof row.id === "string" &&
			typeof row.uri === "string",
	);
}

export async function findVerificationEvidence(
	host: SettlementHost,
	receipt: Receipt,
	evidenceRefs?: string[],
): Promise<{ id: string; uri: string } | undefined> {
	return (await attemptEvidence(host, receipt)).find(
		(row) =>
			row.kind === "test_report" &&
			row.claimKey === "verification" &&
			(evidenceRefs?.includes(row.id) || evidenceRefs?.includes(row.uri)),
	);
}

/** The newest CMS theme commit this Attempt submitted as evidence. */
export async function findThemeCommitEvidence(
	host: SettlementHost,
	receipt: Receipt,
): Promise<{ evidenceId: string; evidenceUri: string } | undefined> {
	const evidence = (await attemptEvidence(host, receipt)).find(
		(row) => row.kind === THEME_COMMIT_EVIDENCE_KIND,
	);
	return evidence && { evidenceId: evidence.id, evidenceUri: evidence.uri };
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
		delete receipt.themeCommitProof;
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
