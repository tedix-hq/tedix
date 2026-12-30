import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { alive } from "./lane-processes";
import { readRetentionConfig } from "./lane-retention-config";
import { pathInUse } from "./lane-retention-runs";
import type { Receipt } from "./lane-receipts";
import {
	awaitsRetry,
	hasRetiredQuestion,
	isSettlementOutcome,
	retainsInterruptedWork,
} from "./lane-retry-state";
import { runDirectories } from "./lane-run-directory-inspection";
import {
	checkoutSettlementTimedOut,
	checkoutSuperseded,
	runFolderSettled,
	runRecordOpen,
	tryRunFolderLock,
} from "./lane-run-guard";
import type { RunSizes } from "./lane-run-sizes";
import {
	CLEANUP_RETRY_CEILING_MS,
	CLEANUP_RETRY_MS,
	RUN_CHECKOUT_NAME,
} from "./lane-worktree";
import { INTERRUPTED_REMOVAL, staleFolder } from "./lane-worktree-folder";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";

export { runDirectories, runReferences } from "./lane-run-directory-inspection";

/** Archived run folders kept per runner; the sweep deletes older ones. */
const ARCHIVED_RUNS_KEPT = 100;

export class RunCheckoutCleanup {
	private cleanupAfter = new Map<string, { at: number; tries: number }>();
	private refusals = new Map<string, string>();

	constructor(
		private readonly directory: string,
		private readonly repo: string,
		private readonly deps: Pick<RunnerDeps, "cleanup" | "freeDiskBytes">,
		private readonly log: RunnerLog["log"],
		private readonly runs: {
			running: ReadonlyMap<string, Promise<void>>;
			preparing: ReadonlySet<string>;
			stopping: () => boolean;
		},
		private readonly tasks: ReadonlyMap<string, Promise<void>>,
		private readonly sizes: RunSizes,
	) {}

	clearRetry(path: string) {
		this.cleanupAfter.delete(path);
	}

	lastRefusal(path: string) {
		return this.refusals.get(path);
	}

	hasActiveRun(itemId: string) {
		return this.runs.running.has(itemId) || this.runs.preparing.has(itemId);
	}

	hasActiveTask(itemId: string) {
		return this.hasActiveRun(itemId) || this.tasks.has(itemId);
	}

	/** Remembers why a path was last refused, whichever pass asked. */
	private noteRefusal(path: string, then?: (reason: string) => void) {
		return (reason: string) => {
			this.refusals.set(path, reason);
			then?.(reason);
		};
	}
	private noteStopped(itemId: string) {
		return (summary: string) =>
			this.log("run-processes-stopped", itemId, summary);
	}
	/**
	 * Whether a cleanup of this path may run now. Saying yes books the next
	 * try, later after each refusal; a successful cleanup forgets the path.
	 */
	cleanupDue(path: string): boolean {
		const last = this.cleanupAfter.get(path);
		if (last && Date.now() < last.at) return false;
		const tries = last?.tries ?? 0;
		this.cleanupAfter.set(path, {
			at:
				Date.now() +
				Math.min(CLEANUP_RETRY_MS * 2 ** tries, CLEANUP_RETRY_CEILING_MS),
			tries: tries + 1,
		});
		return true;
	}
	/**
	 * A run directory is reclaimable only when no receipt refers to it and no
	 * live or preparing run holds its Work.
	 */
	orphanRun(
		name: string,
		itemId: string,
		run: string,
		receipted: ReadonlySet<string>,
		referenced: string[],
	): boolean {
		return (
			!receipted.has(name) &&
			!this.hasActiveTask(itemId) &&
			!referenced.some(
				(repo) => repo === resolve(run) || repo.startsWith(resolve(run) + sep),
			)
		);
	}
	async cleanupOrphanRun(
		run: string,
		itemId: string,
		evict = false,
		refused?: (reason: string) => void,
	) {
		let kept = false;
		for (const name of readdirSync(run)) {
			if (/^repo\.orphan-(?!removed-\d+$)/.test(name)) {
				kept = true;
				continue;
			}
			if (!RUN_CHECKOUT_NAME.test(name) && !name.startsWith("repo")) continue;
			// A dispatch that began after this run looked orphaned provisions
			// its checkout here; keep the directory for it.
			if (this.hasActiveRun(itemId)) return;
			const repo = join(run, name);
			if (
				await this.deps.cleanup(
					this.repo,
					repo,
					evict,
					this.noteRefusal(run, refused),
					this.noteStopped(itemId),
				)
			)
				this.log("worktree-cleaned", itemId, repo);
			else kept = true;
		}
		if (kept) return;
		if (this.hasActiveRun(itemId)) return;
		this.archiveRun(run, itemId);
	}
	/**
	 * A retry that found its checkout dirty or unlanded got a sibling path
	 * (`repo-2`, `repo-3`, …) and the receipt moved on with it. The earlier
	 * siblings belong to no receipt. Superseded checkouts use the retry
	 * cleanup below, which saves their work without waiting for settlement.
	 */
	async cleanupUnreferencedCheckouts(
		run: string,
		itemId: string,
		referenced: string[],
		evict: boolean | "completed" = false,
		refused?: (reason: string) => void,
	) {
		for (const name of readdirSync(run)) {
			if (this.hasActiveRun(itemId)) return;
			const repo = join(run, name);
			if (
				!RUN_CHECKOUT_NAME.test(name) ||
				referenced.includes(resolve(repo)) ||
				checkoutSuperseded(repo) ||
				!this.cleanupDue(
					evict === "completed"
						? `completed:${repo}`
						: evict
							? `evict:${repo}`
							: repo,
				)
			)
				continue;
			if (
				await this.deps.cleanup(
					this.repo,
					repo,
					evict,
					this.noteRefusal(repo, refused),
					this.noteStopped(itemId),
				)
			) {
				this.cleanupAfter.delete(repo);
				this.cleanupAfter.delete(`evict:${repo}`);
				this.cleanupAfter.delete(`completed:${repo}`);
				this.log("worktree-cleaned", itemId, repo);
			}
		}
	}
	/** Release replaced checkouts and time out old ones without touching the
	 * run's evidence or receipt. During finalization, only release siblings.
	 */
	async cleanupRetryCheckouts(run: string, itemId: string, ownRun = false) {
		if (!existsSync(run)) return;
		const entries = readdirSync(run);
		const kept = entries.filter((name) => !RUN_CHECKOUT_NAME.test(name)).sort();
		for (const name of entries) {
			if ((!ownRun && this.hasActiveRun(itemId)) || this.runs.stopping())
				return;
			if (!RUN_CHECKOUT_NAME.test(name)) continue;
			const repo = join(run, name);
			const superseded = checkoutSuperseded(repo);
			if (!superseded && (ownRun || !checkoutSettlementTimedOut(repo)))
				continue;
			const mode = superseded ? "superseded" : "unconfirmed";
			const retry = `${mode}:${repo}`;
			if (!this.cleanupDue(retry)) continue;
			if (
				await this.deps.cleanup(
					this.repo,
					repo,
					mode,
					this.noteRefusal(repo, (reason) => {
						if (superseded)
							this.log("checkout-held", itemId, `${repo}: ${reason}`);
					}),
				)
			) {
				this.clearRetry(retry);
				this.refusals.delete(repo);
				this.sizes.removed(basename(run));
				this.log(
					superseded ? "checkout-replaced" : "checkout-released-unconfirmed",
					itemId,
					superseded
						? `${repo} released after its receipt moved to a replacement checkout`
						: `${repo} released without confirmed settlement; kept receipt if present and files in ${run}: ${kept.join(", ") || "(none)"}`,
				);
			}
		}
	}

	/**
	 * Archives a run folder once no checkout or recovery folder is left in it.
	 * The checkout a receipt names can be removed while a sibling still stands;
	 * when the sibling goes later, nothing else returns to the folder, and the
	 * cap pass kept asking Git to read a checkout that was already gone.
	 */
	archiveEmptiedRun(run: string, itemId: string, completed = false) {
		if (
			!existsSync(run) ||
			readdirSync(run).some(
				(name) => name.startsWith("repo") || RUN_CHECKOUT_NAME.test(name),
			)
		)
			return;
		this.archiveRun(run, itemId, completed);
	}
	private archiveRun(run: string, itemId: string, completed = false) {
		if (!runFolderSettled(run, completed)) return;
		const archive = join(this.directory, "archive");
		mkdirSync(archive, { recursive: true, mode: 0o700 });
		renameSync(run, join(archive, `${basename(run)}-${Date.now()}`));
		this.sizes.removed(basename(run));
		this.cleanupAfter.delete(run);
		this.cleanupAfter.delete(`completed:${run}`);
		this.log("run-archived", itemId, run);
	}
	/** Finish deletions interrupted after checkout cleanup saved unique work. */
	async removeStaleRecoveries(run: string, itemId: string) {
		for (const name of readdirSync(run)) {
			if (this.hasActiveRun(itemId)) return;
			const recovery = join(run, name);
			if (!INTERRUPTED_REMOVAL.test(name) || !staleFolder(recovery)) continue;
			// Only this suffix comes from an interrupted removal of a checkout
			// whose unique work was already saved.
			if (!runFolderSettled(run) && !checkoutSettlementTimedOut(recovery))
				continue;
			if (await pathInUse(recovery)) continue;
			await rm(recovery, { recursive: true, force: true, maxRetries: 3 });
			this.log("recovery-removed", itemId, recovery);
		}
	}
	/** Deletes the oldest archived run folders beyond `ARCHIVED_RUNS_KEPT`. */
	async trimArchive() {
		const archive = join(this.directory, "archive");
		const cutoff =
			Date.now() - readRetentionConfig(process.env).archiveMaxAgeMs;
		// An archived name ends with the time it was archived.
		const oldestFirst = runDirectories(archive)
			.map((name) => ({
				name,
				at: Number(name.slice(name.lastIndexOf("-") + 1)) || 0,
			}))
			.sort((a, b) => a.at - b.at);
		const excess = oldestFirst.slice(
			0,
			Math.max(0, oldestFirst.length - ARCHIVED_RUNS_KEPT),
		);
		let pruned = 0;
		for (const { name, at } of excess) {
			if (this.runs.stopping()) return;
			if (at <= 0 || at > cutoff) continue;
			const runName = name.slice(0, name.lastIndexOf("-"));
			const lock = tryRunFolderLock(this.directory, runName.slice(0, 36));
			if (!lock) continue;
			try {
				if (runRecordOpen(join(this.directory, "runs", runName))) continue;
				const path = join(archive, name);
				if (
					readdirSync(path).some((child) => /^(?:repo|task|lane-)/.test(child))
				)
					continue;
				if (await pathInUse(path)) continue;
				await rm(path, { recursive: true, force: true });
				pruned++;
			} finally {
				lock.release();
			}
		}
		if (pruned)
			this.log(
				"archive-trimmed",
				undefined,
				`${pruned} oldest archived run folders deleted; ${ARCHIVED_RUNS_KEPT} kept`,
			);
	}
	/**
	 * A checkout may be removed once its run is terminal, admission is resolved,
	 * proof collection and reporting finished, and no live process owns it.
	 * Terminal Attempts save remaining work in Git refs before removal. Cap
	 * pressure may also evict a checkout retained for a retry (`retained`),
	 * including a failed run's checkout kept for the next try.
	 */
	checkoutCleanupReady(receipt: Receipt, retained = false): boolean {
		return (
			["settled", "deferred", "failed"].includes(receipt.phase) &&
			(retained ||
				// A run that lost its lease (a restart whose resume waited out an
				// executor backoff) keeps its checkout and session for the retry,
				// like a failed run; after that window it is evicted to Git refs.
				(receipt.leaseRejected &&
					receipt.outcome === "expired" &&
					!awaitsRetry(receipt)) ||
				(!awaitsRetry(receipt) &&
					((receipt.outcome === "expired" && !receipt.transportInterrupted) ||
						(!retainsInterruptedWork(receipt) &&
							!hasRetiredQuestion(receipt))))) &&
			receipt.admissionState !== "unknown" &&
			// An expired Attempt cannot report its result. If its checkout is
			// evicted, a fresh Attempt restores the saved work from the Git ref.
			(receipt.outcome === "expired" ||
				receipt.pendingCommitProof === undefined) &&
			!!receipt.repo &&
			resolve(receipt.repo).startsWith(resolve(this.directory, "runs") + sep) &&
			(!receipt.pid || !alive(receipt.pid))
		);
	}
	async cleanupWorktree(
		receipt: Receipt,
		{
			retained = false,
			ownRun = false,
			completed = false,
			refused,
		}: {
			retained?: boolean;
			ownRun?: boolean;
			completed?: boolean;
			refused?: (reason: string) => void;
		} = {},
	) {
		if (!this.checkoutCleanupReady(receipt, retained || completed)) return;
		// A settle-time call finishes the running slot it holds; every other
		// call rechecks that no live or preparing run uses this checkout. An
		// earlier version can share the checkout a newer run is reusing.
		if (!ownRun && this.hasActiveRun(receipt.itemId)) return;
		// An earlier pass may have removed the checkout while a sibling or a
		// recovery folder kept the run folder; the call then only releases the
		// registration, and the booked retry stays so the folder is revisited.
		if (receipt.repoFree) {
			this.archiveEmptiedRun(dirname(receipt.repo!), receipt.itemId);
			return;
		}
		const present = existsSync(receipt.repo!);
		const freeBefore = present ? this.deps.freeDiskBytes(this.directory) : 0;
		if (
			await this.deps.cleanup(
				receipt.sourceRepo ?? this.repo,
				receipt.repo!,
				completed
					? "completed"
					: isSettlementOutcome(receipt.outcome)
						? "terminal"
						: retained,
				this.noteRefusal(receipt.repo!, refused),
				this.noteStopped(receipt.itemId),
			)
		) {
			this.refusals.delete(receipt.repo!);
			if (present) {
				this.cleanupAfter.delete(receipt.repo!);
				const freedBytes = Math.max(
					0,
					this.deps.freeDiskBytes(this.directory) - freeBefore,
				);
				this.log(
					"worktree-cleaned",
					receipt.itemId,
					`${receipt.repo}; freed ${freedBytes} bytes`,
				);
			}
			this.archiveEmptiedRun(dirname(receipt.repo!), receipt.itemId, completed);
		}
	}
}
