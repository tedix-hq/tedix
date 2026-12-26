import type { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { THEME_COMMIT_EVIDENCE_KIND } from "@tedix/api-contract/schemas/site-versions";
import type * as z from "zod";
import { CliReadError } from "./hooks/cli-json-read";
import type { DeploymentSchema } from "./lane-deployment-schema";
import { LaneCommitFetchError } from "./lane-landing";
import { LaneLocalBranchProofReadError } from "./lane-local-branch-proof";
import { runnerFailure } from "./lane-receipt-schema";
import { type Receipt, sendsCommitBack } from "./lane-receipts";
import { LaneOutcomeReadError } from "./lane-result";
import {
	LaneResultRefusedError,
	LaneResultRevisionError,
	LaneSkillProofReadError,
} from "./lane-result-proof";
import {
	LaneRuntimeAppProofReadError,
	runtimeAppRevisionProof,
} from "./lane-runtime-app-proof";
import { transientReadFailure } from "./read-retry";
import {
	findThemeCommitEvidence,
	findVerificationEvidence,
	submitDeclaredAttemptEvidence,
} from "./runner-settlement-evidence-recovery";
import type { SettlementHost } from "./runner-settlement-host";

export { recoverLandedCommits } from "./runner-settlement-evidence-recovery";

export async function verifyPendingCommitProof(
	host: SettlementHost,
	receipt: Receipt,
	path: string,
	lease: { stop: () => void },
): Promise<boolean> {
	host.save(path, receipt);
	try {
		await host.leases.renewRun(receipt);
	} catch (error) {
		if (!receipt.leaseRejected)
			host.log("proof-heartbeat-retained", receipt.itemId, String(error));
		return false;
	}
	lease.stop = host.leases.keepLease(receipt);
	try {
		delete receipt.recoveredCommits;
		delete receipt.existingCommitsProven;
		const declaredEvidence = await submitDeclaredAttemptEvidence(host, receipt);
		if (
			declaredEvidence &&
			receipt.laneResult &&
			!receipt.laneResult.evidenceRefs?.includes(declaredEvidence.id)
		)
			receipt.laneResult.evidenceRefs = [
				declaredEvidence.id,
				...(receipt.laneResult.evidenceRefs ?? []).slice(0, 29),
			];
		if (receipt.repoFree) {
			receipt.commits = [];
			if (
				receipt.resultFormatError &&
				!receipt.laneResult &&
				receipt.outcome === "succeeded"
			)
				await host.recoverUndeclaredResult(receipt);
			if (
				receipt.laneResult?.outcome === "already_satisfied" ||
				receipt.laneResult?.outcome === "landed_unverified" ||
				(receipt.laneResult?.outcome === "completed" &&
					!!receipt.laneResult.existingCommits?.length) ||
				(receipt.laneResult &&
					"repositoryProof" in receipt.laneResult &&
					receipt.laneResult.repositoryProof)
			) {
				receipt.outcome = "failed";
				receipt.note =
					"A repo-free task cannot claim repository delivery or CI recovery; return its answer and evidence on the Work.";
			}
		} else if (
			receipt.laneResult?.outcome === "already_satisfied" ||
			receipt.laneResult?.outcome === "waiting_on_user" ||
			receipt.laneResult?.outcome === "blocked" ||
			receipt.laneResult?.outcome === "deferred" ||
			(receipt.laneResult !== undefined &&
				"repositoryProof" in receipt.laneResult &&
				receipt.laneResult.repositoryProof !== undefined)
		) {
			let fencedWork:
				| Awaited<ReturnType<typeof host.proof.checkResultFence>>
				| undefined;
			if (
				receipt.laneResult.outcome === "already_satisfied" ||
				receipt.laneResult.outcome === "waiting_on_user" ||
				receipt.laneResult.outcome === "blocked" ||
				receipt.laneResult.outcome === "deferred"
			)
				fencedWork = await host.proof.checkResultFence(receipt);
			if (receipt.laneResult.outcome === "already_satisfied") {
				if (!receipt.laneResult.ciApprovalId) {
					receipt.outcome = "failed";
					receipt.note =
						`Result rejected: outcome=already_satisfied is reserved for approved CI recovery and requires ciApprovalId. For a non-CI task already satisfied on origin/main, use outcome=completed with existingCommits and Attempt verification evidence (when deployed and verified), or outcome=landed_unverified with existingCommits (full SHAs already on origin/main) and unverified (what remains unchecked). ${receipt.note ?? ""}`.slice(
							0,
							1800,
						);
				} else {
					let response: unknown;
					try {
						response = await host.call(
							[
								"work",
								"approval-audit-list",
								"--input",
								JSON.stringify({
									proposalId: receipt.laneResult.ciApprovalId,
									limit: 1,
								}),
							],
							receipt.session,
							receipt.executorKey,
						);
					} catch (error) {
						throw new LaneOutcomeReadError(String(error));
					}
					receipt.existingProof = await host.deps.verifyExisting(
						receipt.repo!,
						receipt.laneResult,
						undefined,
						{ orgId: fencedWork!.orgId, response },
					);
					receipt.note = `Verified preexisting outcome: ${receipt.existingProof.evidenceUri}. Root cause: ${receipt.existingProof.rootCause}`;
				}
				receipt.commits = [];
			} else if (
				"repositoryProof" in receipt.laneResult &&
				receipt.laneResult.repositoryProof
			) {
				receipt.repositoryProof = await host.deps.verifyRepository(
					receipt.repo!,
					receipt.laneResult,
				);
				receipt.commits = [receipt.repositoryProof.commitSha];
				receipt.note = `Verified ${receipt.repositoryProof.commitSha.slice(0, 12)} on ${receipt.repositoryProof.repository} with green CI: ${receipt.repositoryProof.evidenceUri}. ${receipt.note}`;
			} else receipt.commits = [];
		} else {
			receipt.commits = await host.deps.landedCommits(
				receipt.repo!,
				receipt.baseCommit!,
				receipt.pendingCommitProof!,
				undefined,
				{
					workItemId: receipt.itemId,
					verifySession:
						receipt.outcome === "succeeded" &&
						(receipt.laneResult?.outcome === "completed" ||
							receipt.laneResult?.outcome === "landed_unverified" ||
							receipt.laneResult === undefined)
							? (session, sha, at) =>
									host.proof.checkCommitCustody(receipt, session, sha, at, {
										alreadyLanded: true,
									})
							: undefined,
				},
			);
			// Recheck reachability at settlement before recovery can call a
			// collected commit landed or use it to complete the Work.
			receipt.commits = await host.deps.mainCommits(
				receipt.repo!,
				receipt.commits,
			);
			if (receipt.outcome === "succeeded" && !receipt.laneResult)
				await host.recoverUndeclaredResult(receipt);
			if (
				receipt.outcome === "succeeded" &&
				receipt.laneResult?.outcome === "landed_unverified" &&
				!receipt.commits?.length
			) {
				// Earlier commits count only when the result names them as
				// existing and the checkout proves it; a claimed new change
				// with no commit of its own still fails.
				const cited = receipt.laneResult.existingCommits && [
					...new Set(receipt.laneResult.existingCommits),
				];
				const unproven = cited
					? await host.deps.existingCommits(receipt.repo!, cited)
					: undefined;
				if (cited && !unproven) {
					receipt.commits = cited;
					receipt.existingCommitsProven = true;
					receipt.note = `No change was needed: the run changed nothing and cited ${cited.length === 1 ? "a commit" : "commits"} already on origin/main (${cited.map((sha) => sha.slice(0, 12)).join(", ")}). ${receipt.note}`;
				} else {
					receipt.outcome = "failed";
					receipt.note = `The result says a change landed, but no commit for it is on origin/main. ${unproven ? `The existing commits it cites are not proven: ${unproven}. ` : ""}${receipt.note}`;
				}
			} else if (
				receipt.outcome === "succeeded" &&
				receipt.laneResult?.outcome === "completed" &&
				receipt.laneResult.existingCommits?.length &&
				!receipt.commits?.length
			) {
				const cited = [...new Set(receipt.laneResult.existingCommits)];
				const unproven = await host.deps.existingCommits(receipt.repo!, cited);
				if (unproven) {
					receipt.outcome = "failed";
					receipt.note = `The result cites existing commits as completed, but they are not proven: ${unproven}. ${receipt.note}`;
				} else {
					receipt.commits = cited;
					receipt.existingCommitsProven = true;
					const shortShas = cited.map((sha) => sha.slice(0, 12)).join(", ");
					let deployments: z.infer<typeof DeploymentSchema>[] | undefined;
					let deployError: string | undefined;
					try {
						deployments = await host.deps.landedDeployments(
							receipt.repo!,
							cited,
							undefined,
							host.options.scope,
						);
					} catch (error) {
						if (error instanceof LaneCommitFetchError) throw error;
						deployError = String(error)
							.replace(/\s+/g, " ")
							.trim()
							.slice(0, 400);
					}
					if (deployments === undefined) {
						receipt.outcome = "landed_unverified";
						receipt.note = `No change was needed: cited ${cited.length === 1 ? "commit" : "commits"} already on origin/main (${shortShas}), but deployment is not yet confirmed (${deployError}); verification is required after deployment. ${receipt.note}`;
					} else {
						const evidence = await findVerificationEvidence(
							host,
							receipt,
							receipt.laneResult.evidenceRefs,
						);
						if (!evidence) {
							receipt.outcome = "landed_unverified";
							receipt.note = `No change was needed: cited ${cited.length === 1 ? "commit" : "commits"} already on origin/main (${shortShas}), but this Attempt did not cite a live verification test_report; verification is required. ${receipt.note}`;
						} else {
							const deployedNote = deployments.length
								? `and deployed (${deployments.map((d) => `${d.url}@${d.sha.slice(0, 12)}`).join(", ")})`
								: "with no deploy owed";
							receipt.note = `No change was needed: cited ${cited.length === 1 ? "commit" : "commits"} already on origin/main (${shortShas}) ${deployedNote}; live verification confirmed (evidence ${evidence.id}). ${receipt.note}`;
						}
					}
				}
			}
		}
		if (
			receipt.outcome === "succeeded" &&
			receipt.expectsCode &&
			!sendsCommitBack(receipt) &&
			receipt.laneResult?.outcome !== "already_satisfied" &&
			!receipt.commits?.length
		) {
			receipt.skillRevisionProof =
				declaredEvidence?.kind === THEME_COMMIT_EVIDENCE_KIND
					? undefined
					: await host.proof.skillRevisionProof(
							receipt,
							declaredEvidence?.kind === "skill_revision"
								? declaredEvidence.id
								: undefined,
						);
			receipt.runtimeAppProof = receipt.runtimeAppArtifact
				? await runtimeAppRevisionProof(
						receipt.runtimeAppArtifact,
						receipt.itemId,
						receipt.attemptId!,
						(args) => host.call(args, receipt.session, receipt.executorKey),
					)
				: undefined;
			delete receipt.localBranchProof;
			let localBranchReason: string | undefined;
			if (receipt.localBranchArtifact) {
				const result =
					receipt.laneResult?.outcome === "completed"
						? await host.deps.localBranch(receipt.localBranchArtifact, {
								repo: receipt.repo!,
								workItemId: receipt.itemId,
								attemptId: receipt.attemptId!,
								commitSha: receipt.laneResult.commitSha,
								verifySession: (session, sha, at) =>
									host.proof.checkCommitCustody(receipt, session, sha, at),
								call: (args) =>
									host.call(args, receipt.session, receipt.executorKey),
							})
						: { reason: "the result was not declared completed" };
				// Custody of an unpushed commit is part of the branch proof,
				// never a landed-commit recovery.
				delete receipt.recoveredCommits;
				if ("reason" in result) localBranchReason = result.reason;
				else receipt.localBranchProof = result;
			}
			delete receipt.themeCommitProof;
			if (
				!receipt.skillRevisionProof &&
				!receipt.runtimeAppProof &&
				!receipt.localBranchArtifact &&
				receipt.laneResult?.outcome === "completed"
			)
				receipt.themeCommitProof =
					declaredEvidence?.kind === "skill_revision"
						? undefined
						: await findThemeCommitEvidence(
								host,
								receipt,
								declaredEvidence?.kind === THEME_COMMIT_EVIDENCE_KIND
									? declaredEvidence.id
									: undefined,
							);
			if (
				!receipt.skillRevisionProof &&
				!receipt.runtimeAppProof &&
				!receipt.themeCommitProof &&
				!receipt.localBranchProof
			) {
				receipt.outcome = "failed";
				receipt.note = localBranchReason
					? `Local branch delivery is not proven: ${localBranchReason}. ${receipt.note}`
					: `No landed commit or other accepted proof for coding Work. Any one of these counts: a landed commit SHA on origin/main, completed skill revision evidence, installed runtime app revision evidence, or cms_theme_commit evidence for a CMS theme commit in the active theme version. A task that asks for no code change must not be of kind coding. ${receipt.note}`;
			}
		}
	} catch (error) {
		if (
			error instanceof LaneResultRevisionError ||
			error instanceof LaneResultRefusedError
		)
			throw error;
		if (
			error instanceof LaneCommitFetchError ||
			error instanceof LaneSkillProofReadError ||
			error instanceof LaneRuntimeAppProofReadError ||
			error instanceof LaneLocalBranchProofReadError ||
			error instanceof LaneOutcomeReadError ||
			(error instanceof CliReadError &&
				error.code === "WORK_WRITE_CLIENT_BUG") ||
			transientReadFailure(error)
		) {
			// An unavailable proof source cannot prove either success or failure.
			host.log("settlement-proof-deferred", receipt.itemId, String(error));
			lease.stop();
			host.leases.bridgeProofRetry(receipt);
			return false;
		}
		receipt.outcome = "failed";
		receipt.failure = runnerFailure(error, "result_validation");
		// Say whose failure this is and keep what the agent reported.
		receipt.note =
			`The runner failed while checking this run's result (${String(error).slice(0, 400)}). This is a runner fault, not the agent's result. ${receipt.note ?? ""}`.slice(
				0,
				1800,
			);
	}
	delete receipt.pendingCommitProof;
	return true;
}

export function settlementEvidence(
	receipt: Receipt,
): z.infer<typeof WorkAttemptSettlementSchema> | undefined {
	return receipt.localBranchProof
		? { mode: "local_branch", ...receipt.localBranchProof }
		: receipt.skillRevisionProof
			? { mode: "skill_revision", ...receipt.skillRevisionProof }
			: receipt.runtimeAppProof
				? { mode: "runtime_app_revision", ...receipt.runtimeAppProof }
				: receipt.themeCommitProof
					? { mode: "cms_theme_commit", ...receipt.themeCommitProof }
					: receipt.existingCommitsProven && receipt.commits?.length
						? {
								mode: "existing_commits",
								commitShas: receipt.commits,
							}
						: (receipt.repositoryProof ??
							receipt.existingProof ??
							(receipt.commits?.length
								? { mode: "commit", commitShas: receipt.commits }
								: undefined));
}
