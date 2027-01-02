import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { RUN_HEARTBEAT_FILE } from "./supervise-runner-process";
import { isAttemptRefusal, isMissingAgentSession } from "./lease-renewer";
import { type WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import { readLaneReceipts } from "./lane-receipt-io";
import {
	type Receipt,
	type WorkAttempt,
	receiptCostMicros,
} from "./lane-receipts";
import {
	LEASE_BRIDGE_WINDOW_MS,
	SETTLEMENT_BRIDGE_WINDOW_MS,
	isSettlementOutcome,
	attemptEnded,
	needsLeaseAfterRestart,
} from "./lane-retry-state";
import { alive } from "./lane-processes";
import { withdrawLanePush } from "./lane-landing";
import type { latestLeaseAttempt } from "./lane-dispatch-calls";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { LeaseWatch } from "./lane-leases";
import type { RunMaintenance } from "./lane-run-maintenance";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";

type LeaseHost = {
	startedAt: number;
	directory: string;
	receipts: Parameters<typeof readLaneReceipts>[1];
	settlements: ReadonlyMap<string, Promise<void>>;
	settlementKey: (receipt: Receipt) => string;
	running: ReadonlyMap<string, Promise<void>>;
	preparing: ReadonlySet<string>;
	latestAttempt: ReturnType<typeof latestLeaseAttempt>;
	archiveEndedRun: (receipt: Receipt, attempt: WorkAttempt) => Promise<void>;
	reconcileUsage: (receipt: Receipt) => Promise<unknown>;
	recordUnpushedCommits: (receipt: Receipt) => Promise<void>;
	renewLease: ReturnType<RunnerDeps["createHeartbeat"]>;
	log: RunnerLog["log"];
	save: (path: string, receipt: Receipt) => void;
	path: (item: Pick<DispatchItem, "id" | "version">) => string;
	maintenance: Pick<RunMaintenance, "scheduleCleanup">;
	watchLease: LeaseWatch;
	renewQueuedPush: (receipt: Receipt) => void;
	/** Receipts of interrupted runs that wait for memory to come back. */
	waitingResumes: () => ReadonlySet<string>;
	/** Keeps the checkout a tedi works in open for as long as its lease. */
	extendCheckout: (attemptId: string, expiresAt: number) => Promise<void>;
};

export function leaseWritesStopped(receipt: Receipt) {
	return receipt.leaseRejected || receipt.sessionRecovery === "pending";
}

export class RunnerLeases {
	/** Lease renewals for runs a previous runner left, by Attempt ID. */
	private readonly bridgedLeases = new Map<string, () => void>();
	private readonly proofRetries = new Set<string>();
	private readonly refused = new Set<string>();
	readonly refusedBridges: ReadonlySet<string> = this.refused;

	constructor(private readonly host: LeaseHost) {}

	get hasBridges(): boolean {
		return this.bridgedLeases.size > 0;
	}

	stopBridges() {
		for (const attemptId of this.bridgedLeases.keys())
			this.stopBridge(attemptId);
	}

	/**
	 * Renews the leases of runs a previous runner left until this runner takes
	 * each one up. The orphan sweep that continues them comes after the policy,
	 * probe and budget reads of a pass. On 11 Dec 2026 a runner restarting onto
	 * an updated CLI reached it after more than six minutes; nine T3 runs that
	 * were still working lost their five-minute leases and expired.
	 */
	bridgeLeftLeases() {
		const checks: Promise<void>[] = [];
		const wanted = new Set<string>();
		const early = Date.now() - this.host.startedAt < LEASE_BRIDGE_WINDOW_MS;
		// A run that waits for memory keeps its Attempt however long it waits.
		const waiting = this.host.waitingResumes();
		if (early || waiting.size)
			for (const row of readLaneReceipts(
				this.host.directory,
				this.host.receipts,
			).receipts) {
				const attemptId = row.attemptId;
				if (
					!attemptId ||
					!(
						early ||
						waiting.has(
							resolve(this.host.path({ id: row.itemId, version: row.version })),
						)
					) ||
					!needsLeaseAfterRestart(row) ||
					row.sessionRecovery === "pending" ||
					this.refused.has(attemptId) ||
					this.host.settlements.has(this.host.settlementKey(row)) ||
					this.host.running.has(row.itemId) ||
					this.host.preparing.has(row.itemId)
				)
					continue;
				wanted.add(attemptId);
				if (this.bridgedLeases.has(attemptId)) continue;
				checks.push(this.bridgeLease(row, attemptId));
			}
		for (const attemptId of this.bridgedLeases.keys())
			if (!wanted.has(attemptId) && !this.proofRetries.has(attemptId))
				this.stopBridge(attemptId);
		return Promise.all(checks);
	}

	private async bridgeLease(row: Receipt, attemptId: string) {
		// Reserve the slot synchronously so a second restart waits for this
		// batch. A handoff can cancel the check before it starts a watch.
		let cancel: (() => void) | undefined;
		const stop = () => cancel?.();
		this.bridgedLeases.set(attemptId, stop);
		try {
			const attempt = await this.host.latestAttempt(row.itemId);
			if (this.bridgedLeases.get(attemptId) !== stop) return;
			// Full history resolves older or foreign Attempts in the orphan sweep.
			if (
				!attempt ||
				attempt.id !== attemptId ||
				attempt.externalSessionKey !== row.session
			)
				return this.stopBridge(attemptId);
			if (attemptEnded(attempt)) {
				this.stopBridge(attemptId);
				this.refused.add(attemptId);
				if (!row.t3Turn && (!row.pid || !alive(row.pid)))
					await this.host.archiveEndedRun(row, attempt);
				return;
			}
			if (!(Date.parse(attempt.expiresAt ?? "") > Date.now()))
				return this.stopBridge(attemptId);
			const lost = (missing = false) => {
				if (this.bridgedLeases.get(attemptId) !== stop) return;
				if (missing) {
					this.missingSession(row);
					return;
				}
				// The previous runner may have settled and lost the reply.
				// Let recovery read the outcome before changing its receipt.
				if (row.phase === "settling" && isSettlementOutcome(row.outcome)) {
					this.refused.add(attemptId);
					this.stopBridge(attemptId);
				} else this.rejectLease(row);
			};
			cancel = this.keepLease(row, lost);
			this.host.renewLease(this.leaseIdentity(row)).then(
				({ expiresAt }) => this.extendCheckout(row, Date.parse(expiresAt)),
				(error) => {
					if (isAttemptRefusal(error, "heartbeat"))
						lost(isMissingAgentSession(error));
					this.host.log("lease-bridge-failed", row.itemId, String(error));
				},
			);
			this.host.log(
				"lease-bridged",
				row.itemId,
				`Renewing Attempt ${attemptId} until this runner continues ${row.session}`,
			);
		} catch (error) {
			if (this.bridgedLeases.get(attemptId) === stop)
				this.stopBridge(attemptId);
			this.host.log("lease-bridge-check-failed", row.itemId, String(error));
		}
	}

	/** Cover the gap between a transient proof failure and the next settlement pass. */
	bridgeProofRetry(row: Receipt) {
		const id = row.attemptId;
		if (
			!id ||
			row.phase !== "settling" ||
			row.admissionState !== "admitted" ||
			leaseWritesStopped(row) ||
			this.bridgedLeases.has(id)
		)
			return;
		const cancel = this.keepLease(row, () => {
			// A lost renewal may mean the server already settled this Attempt.
			// Let reconciliation read its outcome before changing the receipt.
			this.stopBridge(id);
			this.refused.add(id);
		});
		const timer = setTimeout(
			() => this.stopBridge(id),
			SETTLEMENT_BRIDGE_WINDOW_MS,
		);
		timer.unref();
		this.proofRetries.add(id);
		this.bridgedLeases.set(id, () => {
			clearTimeout(timer);
			this.proofRetries.delete(id);
			cancel();
		});
	}

	stopBridge(attemptId: string) {
		this.bridgedLeases.get(attemptId)?.();
		this.bridgedLeases.delete(attemptId);
	}

	missingSession(receipt: Receipt) {
		if (receipt.attemptId) this.stopBridge(receipt.attemptId);
		if (receipt.sessionRecovery === "attempted") {
			receipt.note =
				"Interrupted after losing the restored session. Checkout work retained.";
			this.rejectLease(receipt);
			return;
		}
		receipt.sessionRecovery = "pending";
		delete receipt.recheckAt;
		this.host.save(
			this.host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
		this.host.log(
			"session-missing",
			receipt.itemId,
			"Stopped lease writes until the original session can be resumed.",
		);
	}

	rejectLease(receipt: Receipt) {
		if (receipt.leaseRejected) return;
		receipt.leaseRejected = true;
		receipt.interrupted = true;
		receipt.outcome = "expired";
		if (receipt.attemptId) this.stopBridge(receipt.attemptId);
		this.host.save(
			this.host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
		this.host.log(
			"lease-expired",
			receipt.itemId,
			"Attempt is no longer authoritative. Stopping this run.",
		);
		this.withdrawPush(receipt);
	}

	/** A stopped run's queued push can no longer be authorized; free its place. */
	withdrawPush(receipt: Receipt) {
		if (!receipt.repo || !receipt.session || receipt.repoFree) return;
		void withdrawLanePush(receipt.repo, receipt.itemId, receipt.session).then(
			(ticket) =>
				ticket &&
				this.host.log(
					"push-withdrawn",
					receipt.itemId,
					`Withdrew queued push ticket ${ticket} of the stopped run`,
				),
			(error) =>
				this.host.log("push-withdraw-failed", receipt.itemId, String(error)),
		);
	}

	/** Only after the child has stopped. A rejected Attempt cannot settle remotely. */
	async releaseExpired(receipt: Receipt, ownRun = false) {
		receipt.phase = "deferred";
		receipt.outcome = "expired";
		receipt.interrupted = true;
		delete receipt.transportInterrupted;
		delete receipt.pendingTurnEnd;
		delete receipt.pendingCommitProof;
		delete receipt.recheckAt;
		this.host.save(
			this.host.path({ id: receipt.itemId, version: receipt.version }),
			receipt,
		);
		this.withdrawPush(receipt);
		await this.handBackCommits(receipt);
		await this.host.reconcileUsage(receipt);
		this.host.maintenance.scheduleCleanup(receipt, ownRun);
	}

	/**
	 * A run that lost its lease can no longer push, and its turn may have
	 * committed after the last time the checkout was read. Say on the Work what
	 * is there while the checkout still exists. On 27 Dec 2026 two commits made
	 * on a stalled Mac were on no record.
	 */
	async handBackCommits(receipt: Receipt) {
		if (receipt.repo && existsSync(join(receipt.repo, ".git")))
			await this.host.recordUnpushedCommits(receipt);
	}

	async renewRun(receipt: Receipt) {
		if (receipt.leaseRejected) throw new Error("Attempt lease expired");
		try {
			const renewed = await this.host.renewLease(this.leaseIdentity(receipt));
			this.extendCheckout(receipt, Date.parse(renewed.expiresAt));
			return renewed;
		} catch (error) {
			if (isMissingAgentSession(error)) this.missingSession(receipt);
			else if (isAttemptRefusal(error, "heartbeat")) this.rejectLease(receipt);
			throw error;
		}
	}

	/**
	 * Renews the Attempt's lease every minute until the returned function is
	 * called. The run's own renewal ends with its child process, while the
	 * proof reads that follow wait their turn behind every other call of this
	 * runner. On 15 Nov 2026 one such wait took five minutes: the server saw no
	 * renewal for half the lease, recorded the run as stopped and took the task
	 * off the ready list.
	 */
	keepLease(
		receipt: Receipt,
		lost = (missing = false) =>
			missing ? this.missingSession(receipt) : this.rejectLease(receipt),
	): () => void {
		// A paused Attempt refuses heartbeats; its hold lasts without them.
		if (leaseWritesStopped(receipt) || receipt.paused) return () => {};
		return this.host.watchLease(
			{
				receipt: this.leaseIdentity(receipt),
				heartbeatPath: join(this.host.directory, RUN_HEARTBEAT_FILE),
			},
			(event) => {
				if (event.kind === "lost") lost(event.missingSession);
				else if (event.kind === "log")
					this.host.log(event.event, receipt.itemId, event.detail);
				else {
					this.extendCheckout(receipt, event.expiry);
					// Settlement can wait behind other runs longer than a lane token lasts.
					// Only a confirmed live Attempt may renew its pending push.
					if (
						receipt.phase === "settling" &&
						receipt.waitingForLanding &&
						!leaseWritesStopped(receipt) &&
						event.expiry > Date.now()
					)
						this.host.renewQueuedPush(receipt);
				}
			},
		).stop;
	}

	/**
	 * A tedi goes on working while its runner restarts, but its checkout takes
	 * no command past the end last written for it. On 26 Dec 2026 a restart
	 * took seven minutes and that end passed two minutes before the resume.
	 */
	private extendCheckout(receipt: Receipt, expiresAt: number) {
		if (
			!receipt.tediTurn ||
			!receipt.attemptId ||
			(receipt.phase !== "running" && receipt.phase !== "admitted") ||
			leaseWritesStopped(receipt) ||
			!Number.isFinite(expiresAt)
		)
			return;
		void this.host
			.extendCheckout(receipt.attemptId, expiresAt)
			.catch((error) =>
				this.host.log(
					"attempt-checkout-register-failed",
					receipt.itemId,
					String(error),
				),
			);
	}

	leaseIdentity(receipt: Receipt): {
		itemId: string;
		attemptId?: string;
		session?: string;
		executorKey?: string;
		costMicros?: number;
		runnerSample?: WorkAttemptRunnerSample;
	} {
		const { itemId, attemptId, session, executorKey, runnerSample } = receipt;
		const costMicros = receiptCostMicros(receipt);
		return {
			itemId,
			attemptId,
			session,
			executorKey,
			runnerSample,
			...(costMicros === undefined ? {} : { costMicros }),
		};
	}
}
