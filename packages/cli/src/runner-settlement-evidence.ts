import { existsSync } from "node:fs";
import type { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type * as z from "zod";
import { CliReadError } from "./hooks/hook-io";
import { type DeploymentSchema, LaneCommitFetchError } from "./lane-landing";
import { LaneLocalBranchProofReadError } from "./lane-local-branch-proof";
import { type Receipt, runnerFailure } from "./lane-receipts";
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
import type { SettlementHost } from "./runner-settlement-helpers";

async function findVerificationEvidence(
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
									host.proof.checkCommitCustody(receipt, session, sha, at)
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
			receipt.laneResult?.outcome !== "already_satisfied" &&
			!receipt.commits?.length
		) {
			receipt.skillRevisionProof = receipt.skillRevisionArtifact
				? await host.proof.skillRevisionProof(receipt)
				: undefined;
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
			if (
				!receipt.skillRevisionProof &&
				!receipt.runtimeAppProof &&
				!receipt.localBranchProof
			) {
				receipt.outcome = "failed";
				receipt.note = localBranchReason
					? `Local branch delivery is not proven: ${localBranchReason}. ${receipt.note}`
					: `No landed commit SHA on origin/main, completed skill revision evidence or installed runtime app revision evidence for coding Work. A task that asks for no code change must not be of kind coding. ${receipt.note}`;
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
			if (
				receipt.outcome === "failed" &&
				receipt.missingResultPush === "pending" &&
				!receipt.laneResult &&
				receipt.repo === workCommitsRepo &&
				(await host.deps.canPushRetained(workCommitsRepo, receipt.itemId))
			) {
				await host.proof.checkResultFence(receipt);
				receipt.missingResultPush = "attempted";
				host.save(path, receipt);
				receipt.missingResultPushRefusal = await host.deps.pushRetained(
					workCommitsRepo,
					{
						...host.ownerEnv,
						TEDIX_WORK_ID: receipt.itemId,
						TEDIX_AGENT_SESSION: receipt.session,
					},
				);
				host.save(path, receipt);
				landed = await host.deps.workCommits(
					workCommitsRepo,
					receipt.itemId,
					receipt.baseCommit,
				);
			}
			if (receipt.missingResultPush === "attempted")
				await host.recordUnpushedCommits(receipt);
		} catch (error) {
			host.log("settlement-proof-deferred", receipt.itemId, String(error));
			host.save(path, receipt);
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

export function settlementEvidence(
	receipt: Receipt,
): z.infer<typeof WorkAttemptSettlementSchema> | undefined {
	return receipt.localBranchProof
		? { mode: "local_branch", ...receipt.localBranchProof }
		: receipt.skillRevisionProof
			? { mode: "skill_revision", ...receipt.skillRevisionProof }
			: receipt.runtimeAppProof
				? { mode: "runtime_app_revision", ...receipt.runtimeAppProof }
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
