import { existsSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { alive } from "./lane-processes";
import type { Receipt } from "./lane-receipts";
import { hasSettledOutcome } from "./lane-retry-state";
import {
	RunCheckoutCleanup,
	runDirectories,
	runReferences,
} from "./lane-run-checkout-cleanup";
import { enforceCheckoutCap } from "./lane-run-checkout-cap";
import { runFolderSettled, tryRunFolderLock } from "./lane-run-guard";
import { RunSessionSweep } from "./lane-run-session-sweep";
import { RunSizes } from "./lane-run-sizes";
import type { ServeOptions } from "./lane-serve-options";
import { DEFAULT_LANE_CHECKOUT_CAP_BYTES } from "./lane-worktree";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";

/**
 * How often a runner sweeps `runs/` for settled checkouts and enforces the
 * retained cap; the first pass after start always sweeps.
 */
const RUNS_SWEEP_INTERVAL_MS = 10 * 60_000;
/**
 * Maintenance key for the runs sweep; receipt maintenance is keyed by Work id,
 * which is a UUID and can never equal this.
 */
const RUNS_SWEEP_KEY = "runs-sweep";

export class RunMaintenance {
	private cleanupCursor = 0;
	private orphanCursor = 0;
	private readonly tasks = new Map<string, Promise<void>>();
	private runsSweptAt = 0;
	private runsSweepChanged?: Set<string>;

	private readonly checkout: RunCheckoutCleanup;
	private readonly sizes: RunSizes;
	private readonly sessions: RunSessionSweep;

	constructor(
		private readonly directory: string,
		private readonly options: Pick<ServeOptions, "repo" | "checkoutCapBytes">,
		deps: Pick<
			RunnerDeps,
			"cleanup" | "directoryBytes" | "freeDiskBytes" | "t3Threads"
		>,
		private readonly log: RunnerLog["log"],
		private readonly runs: {
			running: ReadonlyMap<string, Promise<void>>;
			preparing: ReadonlySet<string>;
			stopping: () => boolean;
			scanReceipts: () => {
				receipts: Receipt[];
				blockers: ReadonlyMap<string, string>;
			};
			forgetReceipt: (name: string) => void;
			completedAndLanded?: (
				source: string,
				itemId: string,
				fetch: boolean,
			) => Promise<boolean>;
		},
	) {
		this.sizes = new RunSizes(
			directory,
			(run, seen) => deps.directoryBytes(run, seen),
			log,
		);
		this.checkout = new RunCheckoutCleanup(
			directory,
			options.repo,
			deps,
			log,
			runs,
			this.tasks,
			this.sizes,
		);
		this.sessions = new RunSessionSweep(directory, deps.t3Threads, log, runs);
	}
	has(itemId: string) {
		return this.tasks.has(itemId);
	}
	keys() {
		return this.tasks.keys();
	}
	pending() {
		return this.tasks.values();
	}
	/** Resolves once no cleanup holds this Work, whatever its result. */
	async settled(itemId: string) {
		for (let task; (task = this.tasks.get(itemId));) await task.catch(() => {});
	}
	receiptChanged(itemId: string) {
		this.runsSweepChanged?.add(itemId);
	}
	afterPickup(retained: Receipt[], blockers: ReadonlyMap<string, string>) {
		this.sessions.afterPickup(retained, blockers);
		// The first pass and every interval afterwards sweep every settled run
		// and enforce the retained cap; one task keeps cleanup sequential.
		if (
			!this.tasks.size &&
			Date.now() - this.runsSweptAt >= RUNS_SWEEP_INTERVAL_MS
		) {
			this.runsSweptAt = Date.now();
			const task = this.sweepRuns()
				.catch((error) =>
					this.log("runs-sweep-deferred", undefined, String(error)),
				)
				.finally(() => {
					this.runsSweepChanged = undefined;
					this.tasks.delete(RUNS_SWEEP_KEY);
					// The interval runs from the end of a sweep, so a slow sweep is
					// not followed at once by the next.
					this.runsSweptAt = Date.now();
				});
			this.tasks.set(RUNS_SWEEP_KEY, task);
		}
		// One old checkout per pass, after pickup. Retained work is revisited
		// every ten minutes rather than multiplying Git work by run history.
		for (let n = 0; !this.tasks.size && n < retained.length; n++) {
			const row = retained[this.cleanupCursor++ % retained.length]!;
			if (
				!["settled", "deferred", "failed"].includes(row.phase) ||
				this.runs.running.has(row.itemId) ||
				blockers.has(row.itemId) ||
				!row.repo ||
				!existsSync(row.repo) ||
				!this.checkout.cleanupDue(row.repo)
			)
				continue;
			this.queueCleanup(row);
			break;
		}
		if (!this.tasks.size) this.reclaimOrphanRun(retained, blockers);
	}
	/**
	 * One run directory per pass that no receipt of any version refers to. A
	 * revision bump or a lost receipt leaves the earlier checkout behind, and
	 * the receipt-driven cleanup above never visits it.
	 */
	private reclaimOrphanRun(
		retained: Receipt[],
		blockers: ReadonlyMap<string, string>,
	) {
		const runs = join(this.directory, "runs");
		const names = runDirectories(runs);
		const { referenced, receipted } = runReferences(retained);
		for (let n = 0; n < names.length; n++) {
			const name = names[this.orphanCursor++ % names.length]!;
			const run = join(runs, name);
			const itemId = name.slice(0, 36);
			if (
				blockers.has(itemId) ||
				!this.checkout.orphanRun(name, itemId, run, receipted, referenced) ||
				!this.checkout.cleanupDue(run)
			)
				continue;
			this.trackCleanup(itemId, () =>
				this.checkout
					.cleanupOrphanRun(run, itemId)
					.catch((error) =>
						this.log("cleanup-deferred", itemId, String(error)),
					),
			);
			break;
		}
	}
	/**
	 * The startup and interval sweep: every settled receipt, every orphaned
	 * run directory and every checkout a retry left behind is revisited, the
	 * retained total is trimmed to the configured cap, the archive is trimmed to
	 * its newest folders, and inactive receipts superseded by a newer Work
	 * revision are removed. It runs as one maintenance task so cleanup stays
	 * sequential; each candidate keeps the retry backoff the per-pass cleanup
	 * uses.
	 */
	private async sweepRuns() {
		const { receipts: retained, blockers } = this.runs.scanReceipts();
		// A sweep can outlast an entire run. Defer receipts changed since the snapshot.
		const changed = (this.runsSweepChanged = new Set());
		const runs = join(this.directory, "runs");
		const completedRuns = new Set<string>();
		const checkedSources = new Set<string>();
		const completionResults = new Map<string, boolean>();
		const completedAndLanded = async (run: string, row: Receipt) => {
			if (
				row.repoFree ||
				changed.has(row.itemId) ||
				!runFolderSettled(run, true)
			)
				return false;
			const source = row.sourceRepo ?? this.options.repo;
			const key = `${row.itemId}:${source}`;
			let completed = completionResults.get(key);
			if (completed === undefined) {
				completed =
					(await this.runs.completedAndLanded?.(
						source,
						row.itemId,
						!checkedSources.has(source),
					)) ?? false;
				checkedSources.add(source);
				completionResults.set(key, completed);
			}
			return completed && !changed.has(row.itemId);
		};
		for (const row of retained) {
			if (this.runs.stopping()) return;
			const repo = row.repo;
			// A checkout that is gone still leaves its run folder to archive.
			if (
				!repo ||
				!existsSync(dirname(repo)) ||
				this.runs.running.has(row.itemId) ||
				this.runs.preparing.has(row.itemId) ||
				this.tasks.has(row.itemId) ||
				blockers.has(row.itemId) ||
				changed.has(row.itemId) ||
				!this.checkout.checkoutCleanupReady(row, true)
			)
				continue;
			try {
				await this.trackCleanup(row.itemId, async () => {
					if (
						this.checkout.checkoutCleanupReady(row) &&
						this.checkout.cleanupDue(repo)
					)
						await this.checkout.cleanupWorktree(row);
					// A later Attempt may have completed the Work while this
					// receipt still holds a checkout for retry.
					const run = dirname(repo);
					if (
						!existsSync(run) ||
						!this.checkout.cleanupDue(`completed:${repo}`) ||
						!(await completedAndLanded(run, row))
					)
						return;
					completedRuns.add(resolve(run));
					await this.checkout.cleanupWorktree(row, { completed: true });
					if (!existsSync(repo)) this.checkout.clearRetry(`completed:${repo}`);
				});
			} catch (error) {
				this.log("cleanup-deferred", row.itemId, String(error));
			}
		}
		const { referenced, receipted } = runReferences(retained);
		const byRunName = new Map(
			retained.map((row) => [`${row.itemId}-${row.version}`, row]),
		);
		for (const name of runDirectories(runs)) {
			if (this.runs.stopping()) return;
			const run = join(runs, name);
			const itemId = name.slice(0, 36);
			if (
				this.runs.running.has(itemId) ||
				this.runs.preparing.has(itemId) ||
				this.tasks.has(itemId) ||
				blockers.has(itemId) ||
				changed.has(itemId)
			)
				continue;
			const orphan = this.checkout.orphanRun(
				name,
				itemId,
				run,
				receipted,
				referenced,
			);
			try {
				await this.trackCleanup(itemId, async () => {
					await this.checkout.removeStaleRecoveries(run, itemId);
					await this.checkout.cleanupUnconfirmedCheckouts(run, itemId);
					if (orphan) {
						if (this.checkout.cleanupDue(run))
							await this.checkout.cleanupOrphanRun(run, itemId);
					} else {
						const row = byRunName.get(name);
						const completed =
							completedRuns.has(resolve(run)) ||
							(!!row &&
								this.checkout.cleanupDue(`completed:${run}`) &&
								(await completedAndLanded(run, row)));
						await this.checkout.cleanupUnreferencedCheckouts(
							run,
							itemId,
							referenced,
							completed ? "completed" : false,
						);
						this.checkout.archiveEmptiedRun(run, itemId, completed);
					}
				});
			} catch (error) {
				this.log("cleanup-deferred", itemId, String(error));
			}
		}
		await enforceCheckoutCap({
			directory: this.directory,
			cap: this.options.checkoutCapBytes ?? DEFAULT_LANE_CHECKOUT_CAP_BYTES,
			retained,
			blockers,
			changed,
			checkout: this.checkout,
			sizes: this.sizes,
			stopping: () => this.runs.stopping(),
			trackCleanup: (itemId, cleanup) => this.trackCleanup(itemId, cleanup),
			log: this.log,
		});
		this.sizes.save(runDirectories(runs));
		await this.checkout.trimArchive();
		this.pruneOldReceipts(
			retained.filter(
				(row) => !blockers.has(row.itemId) && !changed.has(row.itemId),
			),
		);
	}
	private pruneOldReceipts(retained: Receipt[]) {
		const latestVersions = new Map<string, number>();
		for (const row of retained)
			latestVersions.set(
				row.itemId,
				Math.max(latestVersions.get(row.itemId) ?? 0, row.version),
			);
		let pruned = 0;
		for (const row of retained) {
			if (
				row.version >= (latestVersions.get(row.itemId) ?? row.version) ||
				// An expired run of an older revision is over too: its Attempt
				// cannot report, and the Work moved on to a newer revision.
				!(
					hasSettledOutcome(row) ||
					(row.phase === "deferred" && row.outcome === "expired")
				) ||
				this.runs.running.has(row.itemId) ||
				this.runs.preparing.has(row.itemId) ||
				(!!row.pid && alive(row.pid)) ||
				(row.pendingCommitProof !== undefined && row.outcome !== "expired") ||
				row.pendingObservation !== undefined ||
				row.completionPending === true ||
				existsSync(
					join(this.directory, "runs", `${row.itemId}-${row.version}`),
				) ||
				(!!row.repo && existsSync(row.repo))
			)
				continue;
			const name = `${row.itemId}-${row.version}.json`;
			try {
				unlinkSync(join(this.directory, name));
				this.runs.forgetReceipt(name);
				pruned++;
			} catch (error) {
				this.log("receipt-prune-deferred", row.itemId, String(error));
			}
		}
		if (pruned)
			this.log(
				"receipts-pruned",
				undefined,
				`${pruned} receipts for superseded Work revisions deleted`,
			);
	}
	/** Called when a run ends: its checkout and its T3 thread are both due. */
	scheduleCleanup(receipt: Receipt, ownRun = false) {
		this.sessions.markDue();
		this.queueCleanup(receipt, ownRun);
	}
	private queueCleanup(receipt: Receipt, ownRun = false) {
		if (this.tasks.has(receipt.itemId)) return;
		this.trackCleanup(
			receipt.itemId,
			() =>
				this.checkout
					.cleanupWorktree(receipt, { ownRun })
					.catch((error) =>
						this.log("cleanup-deferred", receipt.itemId, String(error)),
					),
			ownRun,
		);
	}
	private trackCleanup(
		itemId: string,
		cleanup: () => Promise<void>,
		ownRun = false,
	) {
		const lock = ownRun ? undefined : tryRunFolderLock(this.directory, itemId);
		if (!ownRun && !lock) return Promise.resolve();
		const task = cleanup().finally(() => {
			lock?.release();
			this.tasks.delete(itemId);
		});
		this.tasks.set(itemId, task);
		return task;
	}
}
