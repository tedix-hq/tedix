import { existsSync } from "node:fs";
import { join } from "node:path";
import { isPushConflict } from "./lane-landing";
import type { RunnerFailure } from "./lane-receipt-schema";
import type { Receipt } from "./lane-receipts";
import {
	LaneResultRefusedError,
	LaneResultRevisionError,
} from "./lane-result-proof";
import { isSettlementOutcome } from "./lane-retry-state";
import { leaseWritesStopped } from "./runner-leases";
import { closeoutAttempt } from "./runner-settlement-closeout";
import { completeWork } from "./runner-settlement-completion";
import {
	recoverLandedCommits,
	verifyPendingCommitProof,
} from "./runner-settlement-evidence";
import { settlementKey } from "./runner-settlement-helpers";
import type { SettlementHost } from "./runner-settlement-host";
import { SettlementPush } from "./runner-settlement-push";
import { recordSettlementRoute } from "./runner-settlement-receipt";
import { resolveCredentialRefusal } from "./runner-settlement-refusals";

export function agentResultFailure(receipt: Receipt): RunnerFailure {
	return {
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

export class RunnerSettlement {
	private readonly push: SettlementPush;

	constructor(private readonly host: SettlementHost) {
		this.push = new SettlementPush(host);
	}

	/** Publishes a tedi's commit between its turns; see SettlementPush. */
	publishForTedi(...args: Parameters<SettlementPush["publishForTedi"]>) {
		return this.push.publishForTedi(...args);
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

	renewQueuedPush(receipt: Receipt) {
		this.push.renewQueuedPush(receipt);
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
				delete receipt.themeCommitProof;
				delete receipt.skillRevisionProof;
				delete receipt.pendingCommitProof;
				delete receipt.missingResultPush;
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
			delete receipt.missingResultPush;
			await this.settleRun(receipt, lease);
		} finally {
			lease.stop();
			if (receipt.leaseRejected) await this.host.leases.releaseExpired(receipt);
			// A retained settlement (a credential exchange that timed out, for
			// example) must not let the lease lapse before the next retry: an
			// expired Attempt sends its finished Work to another run.
			else this.host.leases.bridgeProofRetry(receipt);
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
		const { repo } = receipt;
		const landing = await this.push.reconcile(receipt, path);
		if (!landing) return;
		const { pushRefusal } = landing;
		// Read before the proof check or the push refusal replaces it.
		const turnFailure = receipt.failure ?? agentResultFailure(receipt);
		if (
			receipt.pendingCommitProof !== undefined &&
			!(await verifyPendingCommitProof(this.host, receipt, path, lease))
		)
			return;

		// The lane's own verdict decides the Attempt outcome: a result that
		// reports the accepted outcome unconfirmed settles landed_unverified,
		// never succeeded, so Attempt state cannot read as a pass.
		if (
			receipt.outcome === "succeeded" &&
			receipt.laneResult?.outcome === "landed_unverified"
		)
			receipt.outcome = "landed_unverified";

		// Landed commits do not finish a run that stopped to wait: completing
		// its Work would withdraw the question it is waiting on.
		const waiting =
			!!receipt.approvalWait ||
			receipt.laneResult?.outcome === "blocked" ||
			receipt.laneResult?.outcome === "deferred";
		if (receipt.limitState?.reason) {
			receipt.outcome =
				receipt.commits?.length && !waiting ? "landed_unverified" : "failed";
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
			receipt.tediCommit?.state !== "needs_review" &&
			!receipt.repoFree
		) {
			if (
				!(await recoverLandedCommits(this.host, receipt, path, lease, waiting))
			)
				return;
		}
		// A run that lost its runner while it waited for an approval ends as
		// that wait, keeping its checkout and session for after the decision.
		if (
			receipt.outcome === "failed" &&
			receipt.failure?.step === "process_recovery" &&
			receipt.approvalWait &&
			!receipt.held &&
			!pushRefusal
		) {
			receipt.outcome = "cancelled";
			delete receipt.failure;
			receipt.note = `Waiting for exact-call approval ${receipt.approvalWait.id}`;
		}
		// Reconcile any push and landed proof before handing the checkout to a
		// fresh Attempt. A dead process without a result is an interruption.
		if (
			receipt.outcome === "failed" &&
			receipt.failure?.step === "process_recovery" &&
			receipt.admissionState === "admitted" &&
			!receipt.laneResult &&
			!receipt.held &&
			!receipt.approvalWait &&
			!receipt.t3Turn?.stopRequested &&
			!pushRefusal &&
			repo &&
			existsSync(repo)
		) {
			receipt.outcome = "expired";
			receipt.transportInterrupted = true;
			delete receipt.failure;
			receipt.note =
				`Agent process stopped before reporting a result. The next Attempt can continue in the retained checkout. ${receipt.note ?? ""}`.trim();
		}
		if (
			!(await resolveCredentialRefusal(this.host, receipt, path, pushRefusal))
		)
			return;
		if (receipt.outcome === "failed") {
			if (pushRefusal) {
				// The push does not count against the route, but a route fault
				// that ended the turn before it still does.
				recordSettlementRoute(this.host, { ...receipt, failure: turnFailure });
				receipt.note = `${pushRefusal} ${receipt.note ?? ""}`.slice(0, 1800);
				receipt.failure = {
					category: pushRefusal.startsWith(
						"Push refused: this change conflicts",
					)
						? "push_conflict"
						: "runner_error",
					step: "push",
					source: "runner",
					detail: pushRefusal,
				};
			}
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
			receipt.failure ??= agentResultFailure(receipt);
		}
		await closeoutAttempt(this.host, receipt, path, lease);
	}

	async complete(receipt: Receipt, recovered = false) {
		await completeWork(this.host, receipt, recovered);
	}
}
