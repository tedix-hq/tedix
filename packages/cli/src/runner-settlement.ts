import {
	LaneSkillProofReadError,
	LaneResultRevisionError,
	LaneResultRefusedError,
} from "./lane-result-proof";
import { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { type WorkAttemptCloseoutResultSchema } from "@tedix/api-contract/schemas/work-items";
import {
	LaneRuntimeAppProofReadError,
	runtimeAppRevisionProof,
} from "./lane-runtime-app-proof";
import { LaneLocalBranchProofReadError } from "./lane-local-branch-proof";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { LaneOutcomeReadError } from "./lane-result";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isMissingAgentSession } from "./lease-renewer";
import { CliReadError } from "./hooks/hook-io";
import { transientReadFailure } from "./read-retry";
import { recordDispatcherCompletion } from "./dispatcher-health";
import { recordRouteResult } from "./lane-route-health";
import {
	type WorkAttempt,
	laneDeferralAt,
	runnerFailure,
	type Receipt,
	isSettlementOutcome,
	boundedTelemetryTools,
	receiptCostMicros,
} from "./lane-receipts";
import { type DispatchItem } from "./lane-dispatch-skips";
import { recordUnlandedCommits, laneCommitChanges } from "./lane-worktree";
import {
	isPushConflict,
	DeploymentSchema,
	LaneCommitFetchError,
} from "./lane-landing";
import { leaseWritesStopped } from "./runner-leases";
import type { WorkRunner } from "./runner-serve";

/** Completion this Attempt can never obtain, however often it asks. */
class CompletionRefusedError extends Error {}

/** Subject of the Interaction an owner comment opens for the live run. */
const OWNER_UPDATE_SUBJECT = "Acknowledge the owner update before closeout";

/** Closeout refused because the run has not acknowledged an owner comment. */
function ownerUpdateRefusal(error: unknown) {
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

export class RunnerSettlement {
	constructor(
		private readonly host: ReturnType<WorkRunner["settlementHost"]>,
	) {}

	private recordRouteResult(receipt: Receipt) {
		const now = Date.now();
		receipt.routeHealthAt ??= now;
		try {
			recordRouteResult(this.host.directory, receipt, now);
		} catch (error) {
			this.host.log("route-health-write-failed", receipt.itemId, String(error));
		}
	}

	private async findVerificationEvidence(
		receipt: Receipt,
		evidenceRefs?: string[],
	): Promise<{ id: string; uri: string } | undefined> {
		let ledger: { data: unknown[] };
		try {
			ledger = await this.host.call(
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

	settle(receipt: Receipt) {
		if (!receipt.attemptId) return this.settleOnce(receipt);
		this.host.leases.stopBridge(receipt.attemptId);
		const key = settlementKey(receipt);
		const pending = this.host.settlements.get(key);
		if (pending) return pending;
		const settlement = this.settleOnce(receipt).finally(() => {
			this.host.settlements.delete(key);
		});
		this.host.settlements.set(key, settlement);
		return settlement;
	}

	private async settleOnce(receipt: Receipt) {
		const lease = { stop: () => {} };
		try {
			await this.settleRun(receipt, lease);
		} catch (error) {
			if (error instanceof LaneResultRefusedError) {
				lease.stop();
				const declared = receipt.laneResult?.outcome ?? receipt.outcome;
				receipt.outcome = "failed";
				receipt.failure = {
					category: "runner_error",
					source: "runner",
					step: "settlement_refused",
				};
				receipt.note =
					`Tedix refused this run's ${declared} result (${error.message}). The Attempt settles failed. ${receipt.note ?? ""}`.slice(
						0,
						1800,
					);
				this.host.log("settlement-refused", receipt.itemId, error.message);
				delete receipt.laneResult;
				delete receipt.pendingCommitProof;
				await this.settleRun(receipt, lease);
				return;
			}
			if (!(error instanceof LaneResultRevisionError)) throw error;
			lease.stop();
			receipt.outcome = "failed";
			receipt.failure = {
				category: "runner_error",
				source: "runner",
				step: "settlement_revision",
			};
			receipt.transportInterrupted = true;
			receipt.settlementRevisionConflict = true;
			receipt.note = `${error.message}. Checkout and original result log retained. ${receipt.note ?? ""}`;
			delete receipt.laneResult;
			delete receipt.pendingCommitProof;
			await this.settleRun(receipt, lease);
		} finally {
			lease.stop();
			if (receipt.leaseRejected) this.host.leases.releaseExpired(receipt);
		}
	}

	private async settleRun(receipt: Receipt, lease: { stop: () => void }) {
		if (leaseWritesStopped(receipt)) return;
		if (await this.host.deps.darkWake()) {
			this.host.log("settlement-deferred", receipt.itemId, "macOS dark wake");
			return;
		}
		const path = join(
			this.host.directory,
			`${receipt.itemId}-${receipt.version}.json`,
		);
		if (
			receipt.pendingCommitProof === undefined &&
			!isSettlementOutcome(receipt.outcome)
		) {
			this.host.log(
				"settlement-missing-outcome",
				receipt.itemId,
				"Settlement skipped: receipt has no terminal outcome; resume or reconciliation required",
			);
			return;
		}
		receipt.settlementRetries = (receipt.settlementRetries ?? 0) + 1;
		// Revisit before the five-minute Attempt lease can lapse between retries.
		receipt.recheckAt =
			Date.now() + (receipt.settlementRetries === 1 ? 60_000 : 2 * 60_000);
		if (receipt.pendingCommitProof !== undefined) {
			this.host.save(path, receipt);
			try {
				await this.host.leases.renewRun(receipt);
			} catch (error) {
				if (!receipt.leaseRejected)
					this.host.log(
						"proof-heartbeat-retained",
						receipt.itemId,
						String(error),
					);
				return;
			}
			lease.stop = this.host.leases.keepLease(receipt);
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
						await this.host.recoverUndeclaredResult(receipt);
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
						| Awaited<ReturnType<typeof this.host.proof.checkResultFence>>
						| undefined;
					if (
						receipt.laneResult.outcome === "already_satisfied" ||
						receipt.laneResult.outcome === "waiting_on_user" ||
						receipt.laneResult.outcome === "blocked" ||
						receipt.laneResult.outcome === "deferred"
					)
						fencedWork = await this.host.proof.checkResultFence(receipt);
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
								response = await this.host.call(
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
							receipt.existingProof = await this.host.deps.verifyExisting(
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
						receipt.repositoryProof = await this.host.deps.verifyRepository(
							receipt.repo!,
							receipt.laneResult,
						);
						receipt.commits = [receipt.repositoryProof.commitSha];
						receipt.note = `Verified ${receipt.repositoryProof.commitSha.slice(0, 12)} on ${receipt.repositoryProof.repository} with green CI: ${receipt.repositoryProof.evidenceUri}. ${receipt.note}`;
					} else receipt.commits = [];
				} else {
					receipt.commits = await this.host.deps.landedCommits(
						receipt.repo!,
						receipt.baseCommit!,
						receipt.pendingCommitProof,
						undefined,
						{
							workItemId: receipt.itemId,
							verifySession:
								receipt.outcome === "succeeded" &&
								(receipt.laneResult?.outcome === "completed" ||
									receipt.laneResult?.outcome === "landed_unverified" ||
									receipt.laneResult === undefined)
									? (session, sha, at) =>
											this.host.proof.checkCommitCustody(
												receipt,
												session,
												sha,
												at,
											)
									: undefined,
						},
					);
					// Recheck reachability at settlement before recovery can call a
					// collected commit landed or use it to complete the Work.
					receipt.commits = await this.host.deps.mainCommits(
						receipt.repo!,
						receipt.commits,
					);
					if (receipt.outcome === "succeeded" && !receipt.laneResult)
						await this.host.recoverUndeclaredResult(receipt);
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
							? await this.host.deps.existingCommits(receipt.repo!, cited)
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
						const unproven = await this.host.deps.existingCommits(
							receipt.repo!,
							cited,
						);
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
								deployments = await this.host.deps.landedDeployments(
									receipt.repo!,
									cited,
									undefined,
									this.host.options.scope,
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
								const evidence = await this.findVerificationEvidence(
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
						? await this.host.proof.skillRevisionProof(receipt)
						: undefined;
					receipt.runtimeAppProof = receipt.runtimeAppArtifact
						? await runtimeAppRevisionProof(
								receipt.runtimeAppArtifact,
								receipt.itemId,
								receipt.attemptId!,
								(args) =>
									this.host.call(args, receipt.session, receipt.executorKey),
							)
						: undefined;
					delete receipt.localBranchProof;
					let localBranchReason: string | undefined;
					if (receipt.localBranchArtifact) {
						const result =
							receipt.laneResult?.outcome === "completed"
								? await this.host.deps.localBranch(
										receipt.localBranchArtifact,
										{
											repo: receipt.repo!,
											workItemId: receipt.itemId,
											attemptId: receipt.attemptId!,
											commitSha: receipt.laneResult.commitSha,
											verifySession: (session, sha, at) =>
												this.host.proof.checkCommitCustody(
													receipt,
													session,
													sha,
													at,
												),
											call: (args) =>
												this.host.call(
													args,
													receipt.session,
													receipt.executorKey,
												),
										},
									)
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
					this.host.log(
						"settlement-proof-deferred",
						receipt.itemId,
						String(error),
					);
					return;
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
		}

		// The lane's own verdict decides the Attempt outcome: a result that
		// reports the accepted outcome unconfirmed settles landed_unverified,
		// never succeeded, so Attempt state cannot read as a pass.
		if (
			receipt.outcome === "succeeded" &&
			receipt.laneResult?.outcome === "landed_unverified"
		)
			receipt.outcome = "landed_unverified";

		if (receipt.limitState?.reason) {
			receipt.outcome = receipt.commits?.length
				? "landed_unverified"
				: "failed";
			receipt.note = receipt.limitState.reason;
			receipt.failure = {
				category: receipt.limitState.reason.includes("wall time")
					? "timeout"
					: "agent_gave_up",
				step: "attempt_limit",
				source: receipt.limitState.reason.includes("wall time")
					? "runner"
					: "agent",
			};
		}
		if (
			["failed", "cancelled"].includes(receipt.outcome ?? "") &&
			!receipt.settlementRevisionConflict &&
			receipt.laneResult?.outcome !== "blocked" &&
			!receipt.repoFree
		) {
			// Covers stopped children and lost result files, but only for commits
			// this Attempt landed beyond its base; earlier Work commits on main
			// must not rewrite a failed or cancelled Attempt.
			let landed: string[] = [];
			if (receipt.baseCommit) {
				try {
					lease.stop();
					lease.stop = this.host.leases.keepLease(receipt);
					// A vanished run checkout cannot run git fetch; origin/main is
					// shared with the dispatcher's source repository.
					const workCommitsRepo =
						receipt.repo && existsSync(receipt.repo)
							? receipt.repo
							: (receipt.sourceRepo ?? this.host.options.repo);
					landed = await this.host.deps.workCommits(
						workCommitsRepo,
						receipt.itemId,
						receipt.baseCommit,
					);
					if (
						receipt.outcome === "failed" &&
						receipt.missingResultPush === "pending" &&
						!receipt.laneResult &&
						receipt.repo === workCommitsRepo &&
						(await this.host.deps.canPushRetained(
							workCommitsRepo,
							receipt.itemId,
						))
					) {
						await this.host.proof.checkResultFence(receipt);
						receipt.missingResultPush = "attempted";
						this.host.save(path, receipt);
						receipt.missingResultPushRefusal =
							await this.host.deps.pushRetained(workCommitsRepo, {
								...this.host.ownerEnv,
								TEDIX_WORK_ID: receipt.itemId,
								TEDIX_AGENT_SESSION: receipt.session,
							});
						this.host.save(path, receipt);
						landed = await this.host.deps.workCommits(
							workCommitsRepo,
							receipt.itemId,
							receipt.baseCommit,
						);
					}
					if (receipt.missingResultPush === "attempted")
						await this.host.recordUnpushedCommits(receipt);
				} catch (error) {
					this.host.log(
						"settlement-proof-deferred",
						receipt.itemId,
						String(error),
					);
					this.host.save(path, receipt);
					return;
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
		}
		if (receipt.outcome === "failed") {
			if (
				!receipt.repoFree &&
				!receipt.localBranchArtifact &&
				isPushConflict(receipt.laneResult)
			)
				receipt.failure ??= {
					category: "push_conflict",
					step: "push",
					source: "runner",
				};
			if (receipt.resultFormatError && !receipt.laneResult)
				receipt.failure ??= {
					category: "verifier_protocol",
					step: "result_validation",
					source: "runner",
				};
			receipt.failure ??= {
				category: receipt.providerRecovery
					? "provider_stall"
					: receipt.transportInterrupted
						? "transport_interrupted"
						: "agent_gave_up",
				step: "agent_result",
				source:
					receipt.providerRecovery || receipt.transportInterrupted
						? "runner"
						: "agent",
			};
		}
		const failureClass =
			receipt.outcome === "expired" ||
			(receipt.outcome === "failed" &&
				(receipt.routing?.capacityRefused ||
					receipt.failure?.source !== "agent"))
				? "environment"
				: receipt.outcome === "failed"
					? "task"
					: undefined;
		// Share the local failure before remote settlement makes the retry
		// visible to the other runners. Success must be confirmed first.
		if (failureClass === "environment") this.recordRouteResult(receipt);
		const unlanded = recordUnlandedCommits(receipt);
		const settlement: z.infer<typeof WorkAttemptSettlementSchema> | undefined =
			receipt.localBranchProof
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
		const complete =
			receipt.outcome === "succeeded" &&
			(receipt.laneResult?.outcome === "completed" ||
				receipt.laneResult?.outcome === "already_satisfied")
				? {
						expectedWorkItemVersion:
							receipt.settlementWorkVersion ?? receipt.version,
					}
				: undefined;
		this.host.save(path, receipt);
		const statsRepo =
			receipt.repo && existsSync(receipt.repo)
				? receipt.repo
				: (receipt.sourceRepo ?? this.host.options.repo);
		const runnerChanges = statsRepo
			? await laneCommitChanges(statsRepo, receipt.commits ?? [])
			: null;
		if (await this.host.deps.darkWake()) {
			this.host.log("settlement-deferred", receipt.itemId, "macOS dark wake");
			return;
		}
		// A renewal already waiting is sent before the settlement; none follows it.
		lease.stop();
		if (leaseWritesStopped(receipt)) return;
		if (!isSettlementOutcome(receipt.outcome)) {
			this.host.log(
				"settlement-missing-outcome",
				receipt.itemId,
				"Settlement skipped: receipt has no terminal outcome; resume or reconciliation required",
			);
			this.host.save(path, receipt);
			return;
		}
		// Attempt settlement and Work completion hold separate authority: an
		// owner-only Work refuses the closeout claim, but the Attempt's real
		// outcome still settles. A refused closeout is retried once without it;
		// the dedicated completion path keeps the owner review guarded.
		let sentComplete = complete;
		let settled = false;
		const runnerCostMicros = receiptCostMicros(receipt);
		let note = receipt.note!;
		const result = receipt.laneResult;
		if (
			receipt.outcome === "succeeded" &&
			result?.outcome === "review_verdict"
		) {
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
		note = [
			receipt.failure?.category === "provider_setup"
				? receipt.failure.detail
				: undefined,
			note,
			result?.summary,
			result?.note,
		]
			.filter(Boolean)
			.join("\n");
		// Incomplete outcomes and invalid CI declarations settle rejected.
		// Ordinary Work can retry, subject to the failed/rejected streak wait;
		// policy-managed lanes block a rejected verdict on this revision.
		const outcome =
			receipt.outcome === "failed" &&
			(receipt.laneResult?.outcome === "incomplete" ||
				(receipt.laneResult?.outcome === "already_satisfied" &&
					!receipt.laneResult.ciApprovalId))
				? "rejected"
				: receipt.outcome!;
		const settleArgs = () => [
			"work",
			"settle",
			receipt.itemId,
			"--outcome",
			outcome,
			"--note",
			`Result:\n${unlanded}${note}`.slice(0, 2000),
			"--input",
			JSON.stringify({
				...(settlement ? { settlement } : {}),
				...(sentComplete ? { complete: sentComplete } : {}),
				metadata: {
					dispatchVersion: receipt.version,
					...(failureClass ? { failureClass } : {}),
					...(receipt.failure
						? {
								failureCategory: receipt.failure.category,
								failureStep: receipt.failure.step,
								failureSource: receipt.failure.source,
								...(receipt.failure.detail
									? { failureDetail: receipt.failure.detail }
									: {}),
							}
						: {}),
					routing: receipt.routing ?? null,
					session: receipt.session,
					usage: receipt.telemetry?.usage ?? null,
					...(receipt.pricing
						? { runnerCostBasis: receipt.pricing.basis }
						: {}),
					...(receipt.planUsageAtStart
						? { runnerPlanUsageAtStart: receipt.planUsageAtStart }
						: {}),
					...(receipt.subscriptionUsage
						? { runnerSubscription: receipt.subscriptionUsage }
						: {}),
					...(runnerCostMicros === undefined ? {} : { runnerCostMicros }),
					runnerTelemetry: receipt.telemetry
						? {
								...receipt.telemetry,
								brief: "",
								finalMessage: "",
								corrections: [],
								tools: boundedTelemetryTools(receipt.telemetry.tools),
								shas: [],
								workItems: [],
							}
						: null,
					runnerChanges,
					// No spawned child means the run ended before the agent
					// turn; the marker keeps it out of the execution hold.
					...(["failed", "expired", "cancelled"].includes(
						receipt.outcome ?? "",
					) && receipt.pid === undefined
						? { agentTurnStarted: false }
						: {}),
					...(receipt.laneResult ? { laneResult: receipt.laneResult } : {}),
					...(receipt.approvalWait
						? { approvalWait: receipt.approvalWait }
						: {}),
					...(receipt.recoveredCommits?.length
						? { recoveredCommits: receipt.recoveredCommits }
						: {}),
				},
			}),
		];
		try {
			let result: z.infer<typeof WorkAttemptCloseoutResultSchema> | undefined;
			const closeout = () =>
				this.host.call<z.infer<typeof WorkAttemptCloseoutResultSchema>>(
					settleArgs(),
					receipt.session,
					receipt.executorKey,
				);
			// An owner comment that lands after the agent's last turn holds
			// closeout with nobody left to answer it; on 9-10 Dec five Work
			// Items retried like this every few minutes. Record it once as
			// received but unread, then close out; a second refusal settles failed.
			const settleOnce = async () => {
				try {
					return await closeout();
				} catch (error) {
					if (!ownerUpdateRefusal(error)) throw error;
					await this.acknowledgeLateOwnerUpdates(receipt);
					return await closeout();
				}
			};
			try {
				result = await settleOnce();
			} catch (error) {
				if (
					sentComplete &&
					error instanceof CliReadError &&
					(error.status === 409 || error.code === "CONFLICT")
				) {
					const work = await this.host.proof.checkResultFence(receipt);
					if (work.version === sentComplete.expectedWorkItemVersion)
						throw error;
					sentComplete = { expectedWorkItemVersion: work.version };
					result = await settleOnce();
				} else {
					if (
						!sentComplete ||
						!(error instanceof CliReadError) ||
						!(
							error.status === 403 ||
							error.code === "FORBIDDEN" ||
							/\bFORBIDDEN:/.test(error.message)
						)
					)
						throw error;
					sentComplete = undefined;
					this.host.log(
						"closeout-refused",
						receipt.itemId,
						String(error).slice(0, 300),
					);
					result = await settleOnce();
				}
			}
			settled = true;
			// A refused verdict can settle as a failed Attempt while leaving
			// the Check open. Keep the receipt retryable at the same revision.
			if (
				receipt.laneResult?.outcome === "review_verdict" &&
				result?.attempt?.outcome === "failed"
			) {
				receipt.outcome = "failed";
				receipt.note = result.attempt.summary ?? note;
			}
			if (
				receipt.outcome === "succeeded" ||
				receipt.outcome === "landed_unverified"
			)
				this.recordRouteResult(receipt);
			const work = result?.workItem;
			const handedInForReview =
				work?.id === receipt.itemId &&
				work.disposition === "accepted" &&
				!!work.handedInAt;
			const terminalCheck =
				receipt.laneResult?.outcome === "review_verdict" &&
				work?.id === receipt.itemId &&
				work.disposition === "completed";
			if ((sentComplete && !handedInForReview) || terminalCheck) {
				if (
					work?.id !== receipt.itemId ||
					work.disposition !== "completed" ||
					!work.completedAt
				)
					throw new Error(
						"Closeout returned no completed Work. Read back the Attempt before retrying.",
					);
				recordDispatcherCompletion(
					this.host.directory,
					receipt.itemId,
					work.completedAt,
				);
				this.host.log("completed", receipt.itemId, "Work completion confirmed");
			}
			if (handedInForReview)
				this.host.log("handed-in", receipt.itemId, "Waiting for Work review");
			if (sentComplete || handedInForReview || terminalCheck) {
				receipt.completionPending = false;
				delete receipt.completionError;
			}

			receipt.phase =
				receipt.outcome !== "landed_unverified" &&
				(["failed", "expired"].includes(receipt.outcome ?? "") ||
					(receipt.outcome === "cancelled" &&
						!receipt.laneResult &&
						!receipt.held) ||
					receipt.laneResult?.outcome === "deferred" ||
					receipt.laneResult?.outcome === "blocked")
					? "deferred"
					: "settled";
			if (receipt.laneResult?.outcome === "deferred")
				receipt.recheckAt = receipt.approvalWait
					? Date.now() + 60_000
					: laneDeferralAt(receipt.laneResult);
			else delete receipt.recheckAt;
			// A failed run's cause otherwise reaches only the Work note; keep it
			// in the dispatcher log too, between admitted and settled.
			if (receipt.outcome === "failed")
				this.host.log(
					"run-failed",
					receipt.itemId,
					`${receipt.failure ? `${receipt.failure.category} at ${receipt.failure.step}: ` : ""}${(receipt.note ?? "no note").slice(0, 600)}`,
				);
			this.host.log("settled", receipt.itemId, receipt.outcome);
			if (
				!sentComplete &&
				!handedInForReview &&
				!terminalCheck &&
				receipt.outcome === "succeeded"
			) {
				await this.complete(receipt, !!receipt.existingProof);
			}
		} catch (error) {
			if (
				error instanceof LaneResultRevisionError ||
				error instanceof LaneResultRefusedError
			)
				throw error;
			if (!settled && isMissingAgentSession(error)) {
				this.host.leases.missingSession(receipt);
				return;
			}
			if (
				!settled &&
				(receipt.laneResult || ownerUpdateRefusal(error)) &&
				error instanceof CliReadError &&
				/\bNOT_READY:/.test(error.message)
			)
				throw new LaneResultRefusedError(
					(error.message.match(/NOT_READY:[^"\\{]*/)?.[0] ?? error.message)
						.replace(/[\s—-]+$/, "")
						.slice(0, 600),
				);
			if (
				complete &&
				error instanceof CliReadError &&
				(error.status === 403 ||
					/\b(FORBIDDEN|BAD_REQUEST):/.test(error.message) ||
					error.code === "FORBIDDEN" ||
					error.code === "BAD_REQUEST")
			) {
				receipt.phase = "deferred";
				receipt.held = true;
				receipt.completionPending = false;
				receipt.completionError = error.message.slice(0, 600);
			}
			const darkWake = await this.host.deps.darkWake();
			this.host.log(
				darkWake ? "settlement-deferred" : "settlement-retained",
				receipt.itemId,
				darkWake ? "macOS dark wake" : String(error),
			);
		}
		this.host.save(path, receipt);
		if (settled) this.host.offers.reportProviderAllowances();
	}

	/**
	 * Answers, as this run's own session, the owner updates the agent never
	 * saw, saying so. A transient read failure is retried on the next pass;
	 * any other failure leaves the refusal to settle the Attempt failed.
	 */
	private async acknowledgeLateOwnerUpdates(receipt: Receipt) {
		const body = `Received by the runner after this run's agent had finished (Attempt ${receipt.attemptId}). The agent did not read or act on this update; the Attempt settles with the result it already had. A new run is needed to act on it.`;
		let acknowledged = 0;
		try {
			let cursor: unknown;
			for (let page = 0; page < 4; page++) {
				const listed = await this.host.call<{
					data?: Array<{
						request?: { id?: unknown; version?: unknown; subject?: unknown };
					}>;
					hasMore?: boolean;
					nextCursor?: unknown;
				}>(
					[
						"work",
						"interaction-list",
						"--input",
						JSON.stringify({
							workItemId: receipt.itemId,
							kinds: ["coordination"],
							subjectSearch: OWNER_UPDATE_SUBJECT,
							limit: 5,
							...(cursor ? { cursor } : {}),
						}),
					],
					receipt.session,
					receipt.executorKey,
				);
				for (const { request } of listed.data ?? []) {
					if (
						typeof request?.id !== "string" ||
						typeof request.version !== "number" ||
						request.subject !== OWNER_UPDATE_SUBJECT
					)
						continue;
					await this.host.call(
						[
							"work",
							"interaction-respond",
							request.id,
							"--input",
							JSON.stringify({
								expectedRequestVersion: request.version,
								responseKind: "coordination_update",
								resolvesRequest: false,
								body,
							}),
						],
						receipt.session,
						receipt.executorKey,
					);
					acknowledged++;
				}
				if (!listed.hasMore || !listed.nextCursor) break;
				cursor = listed.nextCursor;
			}
		} catch (error) {
			if (transientReadFailure(error)) throw error;
			this.host.log(
				"owner-update-acknowledgment-failed",
				receipt.itemId,
				String(error).slice(0, 400),
			);
		}
		this.host.log(
			"owner-update-acknowledged",
			receipt.itemId,
			`${acknowledged} owner update(s) arrived after the agent finished Attempt ${receipt.attemptId}; recorded as unread`,
		);
	}

	async complete(receipt: Receipt, recovered = false) {
		if (receipt.phase !== "settled" || receipt.outcome !== "succeeded") return;
		if (receipt.laneResult?.outcome === "review_verdict") {
			// The verdict settles a Check; a pending completion would keep it
			// counted as a finishing task forever.
			if (receipt.completionPending) {
				receipt.completionPending = false;
				this.host.save(
					this.host.path({ id: receipt.itemId, version: receipt.version }),
					receipt,
				);
			}
			return;
		}
		if (
			receipt.laneResult?.outcome !== "completed" &&
			receipt.laneResult?.outcome !== "already_satisfied"
		) {
			receipt.completionPending = false;
			receipt.completionError =
				receipt.laneResult?.outcome === "landed_unverified"
					? receipt.laneResult.unverified
					: "The result did not declare the full accepted outcome completed; verification is required.";
			this.host.log(
				"completion-retained",
				receipt.itemId,
				receipt.completionError,
			);
			this.host.save(
				this.host.path({ id: receipt.itemId, version: receipt.version }),
				receipt,
			);
			return;
		}
		const reconcile =
			recovered ||
			receipt.completionPending === true ||
			(receipt.completionRetries ?? 0) >= 5;
		receipt.completionPending = true;
		receipt.completionRetries = (receipt.completionRetries ?? 0) + 1;
		receipt.completionRetryAt =
			Date.now() + (receipt.completionRetries >= 5 ? 15 * 60_000 : 60_000);
		this.host.save(
			this.host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
		try {
			if (!receipt.session || !receipt.executorKey || !receipt.attemptId)
				throw new CompletionRefusedError(
					"Completion retained: original executor identity is missing",
				);
			if (reconcile) {
				const { workItem } = await this.host.call<{
					workItem: DispatchItem & { completedAt?: string | null };
				}>(
					["work", "get", receipt.itemId, "--input", '{"detail":"full"}'],
					receipt.session,
					receipt.executorKey,
				);
				if (!workItem || workItem.id !== receipt.itemId)
					throw new Error("Completion reconciliation could not read its Work");
				if (["completed", "cancelled"].includes(workItem.disposition)) {
					receipt.completionPending = false;
					if (workItem.disposition === "completed" && workItem.completedAt)
						recordDispatcherCompletion(
							this.host.directory,
							receipt.itemId,
							workItem.completedAt,
						);
					this.host.log(
						"completion-observed",
						receipt.itemId,
						workItem.disposition,
					);
				} else {
					if (workItem.version !== receipt.version)
						throw new CompletionRefusedError(
							"Completion retained: Work revision changed",
						);
					const history = await this.host.call<{ data: WorkAttempt[] }>(
						["work", "attempts", receipt.itemId, "--input", '{"limit":1}'],
						receipt.session,
						receipt.executorKey,
					);
					const latest = history.data?.[0];
					if (
						!latest ||
						latest.id !== receipt.attemptId ||
						latest.externalSessionKey !== receipt.session ||
						latest.outcome !== "succeeded"
					) {
						const message =
							"Completion retained: original succeeded Attempt is no longer latest";
						// A newer Attempt stays newer; an unread or lagging outcome
						// may still show this one succeeded.
						throw latest &&
							(latest.id !== receipt.attemptId ||
								latest.externalSessionKey !== receipt.session)
							? new CompletionRefusedError(message)
							: new Error(message);
					}
				}
			}
			if (receipt.completionPending) {
				const completed = await this.host
					.call<{
						id: string;
						disposition: string;
						completedAt?: string | null;
					}>(
						["work", "complete", receipt.itemId],
						receipt.session,
						receipt.executorKey,
					)
					.catch((error: unknown) => {
						throw error instanceof CliReadError &&
							(error.code === "FORBIDDEN" ||
								error.status === 403 ||
								/\bFORBIDDEN:/.test(error.message))
							? new CompletionRefusedError(error.message)
							: error;
					});
				if (
					completed?.id === receipt.itemId &&
					completed.disposition === "completed" &&
					completed.completedAt
				)
					recordDispatcherCompletion(
						this.host.directory,
						receipt.itemId,
						completed.completedAt,
					);
				this.host.log("completed", receipt.itemId, "Work completion confirmed");
			}
			receipt.completionPending = false;
			delete receipt.completionError;
		} catch (error) {
			receipt.completionError = String(error).slice(0, 600);
			// The same Attempt is refused again on every retry; its owner,
			// steward or a new Work revision decides what happens next.
			if (error instanceof CompletionRefusedError)
				receipt.completionPending = false;
			this.host.log(
				"completion-retained",
				receipt.itemId,
				receipt.completionError,
			);
		}
		this.host.save(
			join(this.host.directory, `${receipt.itemId}-${receipt.version}.json`),
			receipt,
		);
	}
}
