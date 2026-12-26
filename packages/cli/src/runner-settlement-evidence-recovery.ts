import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import {
	parseThemeCommitEvidenceUri,
	THEME_COMMIT_EVIDENCE_KIND,
} from "@tedix/api-contract/schemas/site-versions";
import { parseSkillRevisionEvidenceUri } from "@tedix/api-contract/schemas/work-attempts";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { Receipt } from "./lane-receipts";
import { LaneOutcomeReadError } from "./lane-result";
import { LaneResultRefusedError } from "./lane-result-proof";
import { runtimeAppEvidenceUri } from "./lane-runtime-app-proof";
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

export async function submitDeclaredAttemptEvidence(
	host: SettlementHost,
	receipt: Receipt,
): Promise<{ id: string; kind: string } | undefined> {
	const result = receipt.laneResult;
	if (receipt.outcome !== "succeeded" || result?.outcome !== "completed")
		return undefined;
	const declaration = result.attemptEvidence;
	if (!declaration) return undefined;
	const { claimKey, kind, uri } = declaration;
	const skill = receipt.skillRevisionArtifact;
	const runtimeApp = receipt.runtimeAppArtifact;
	const valid = (() => {
		switch (kind) {
			case THEME_COMMIT_EVIDENCE_KIND:
				return !!parseThemeCommitEvidenceUri(uri);
			case "skill_revision": {
				const target = parseSkillRevisionEvidenceUri(uri);
				return (
					!!target &&
					(!skill ||
						(target.skillId === skill.skillId &&
							target.skillRevision === skill.skillRevision))
				);
			}
			case "runtime_app_revision":
				return !!runtimeApp && runtimeAppEvidenceUri(runtimeApp) === uri;
			case "test_report":
				return claimKey === "verification" || !!receipt.localBranchArtifact;
		}
	})();
	if (!valid || uri.startsWith("-") || /[\u0000-\u001f\u007f]/.test(uri))
		throw new LaneResultRefusedError(
			`Declared ${claimKey} ${kind} evidence does not match the Work's proof requirements`,
		);
	await host.proof.checkResultFence(receipt);
	// Use a stable label to recognize a lost reply, even if the server
	// canonicalized the URI when it recorded the evidence.
	const key = createHash("sha256").update(uri).digest("hex");
	const label = `Declared in lane result (${key})`;
	const previous = (await attemptEvidence(host, receipt)).find(
		(row) =>
			row.claimKey === claimKey &&
			row.kind === kind &&
			row.label === label &&
			row.disposition !== "rejected" &&
			row.disposition !== "superseded",
	);
	if (previous) return { id: previous.id, kind };
	const submitted = await host.call(
		[
			"work",
			"submit-evidence",
			receipt.itemId,
			"--input",
			JSON.stringify({ attemptId: receipt.attemptId }),
			"--claim-key",
			claimKey,
			"--evidence-kind",
			kind,
			"--evidence",
			uri,
			"--evidence-label",
			label,
			"--evidence-metadata",
			JSON.stringify({ source: "lane_result" }),
		],
		receipt.session,
		receipt.executorKey,
	);
	if (
		!isRecord(submitted) ||
		submitted.attemptId !== receipt.attemptId ||
		submitted.claimKey !== claimKey ||
		submitted.kind !== kind ||
		typeof submitted.id !== "string" ||
		typeof submitted.uri !== "string"
	)
		throw new LaneOutcomeReadError("Declared evidence receipt is unavailable");
	return { id: submitted.id, kind };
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
	evidenceId?: string,
): Promise<{ evidenceId: string; evidenceUri: string } | undefined> {
	const evidence = (await attemptEvidence(host, receipt)).find(
		(row) =>
			row.kind === THEME_COMMIT_EVIDENCE_KIND &&
			(evidenceId === undefined || row.id === evidenceId),
	);
	return evidence && { evidenceId: evidence.id, evidenceUri: evidence.uri };
}

export async function recoverLandedCommits(
	host: SettlementHost,
	receipt: Receipt,
	path: string,
	lease: { stop: () => void },
	/** A waiting run keeps its outcome, so its Work stays open. */
	waiting: boolean,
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
		if (waiting) return true;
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
