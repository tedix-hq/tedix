import type { RunnerLog } from "./runner-log";
import {
	runFolderSettled,
	runRecordOpen,
	tryRunFolderLock,
} from "./lane-run-guard";
import type { ServeOptions } from "./lane-serve-options";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { StorageBlocks } from "./storage-blocks";
import type { Receipt } from "./lane-receipts";
import {
	hasSettledOutcome,
	retainsInterruptedWork,
	awaitsRetry,
	isSettlementOutcome,
	hasRetiredQuestion,
} from "./lane-retry-state";
import type { RunnerDeps } from "./runner-deps";
import {
	DEFAULT_LANE_CHECKOUT_CAP_BYTES,
	RUN_CHECKOUT_NAME,
	CLEANUP_RETRY_MS,
	CLEANUP_RETRY_CEILING_MS,
	LIVE_RUN_SIZE_MS,
} from "./lane-worktree";
import { alive } from "./lane-processes";
import { staleFolder } from "./lane-worktree-cleanup";
import {
	pruneOpenCodeSessions,
	sharedOpenCodeDatabase,
} from "./opencode-session-prune";
import {
	archiveEndedT3Threads,
	deleteAgedT3Threads,
	pruneArchivedT3Checkpoints,
	removeRunT3Projects,
} from "./t3-thread-archive";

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

/** Archived run folders kept per runner; the sweep deletes older ones. */
const ARCHIVED_RUNS_KEPT = 100;
/**
 * How often a runner archives ended runs' T3 threads when no run has
 * settled since; a backlog larger than one batch is worked off every minute.
 */
const T3_THREAD_SWEEP_INTERVAL_MS = 10 * 60_000;
const T3_THREAD_BACKLOG_INTERVAL_MS = 60_000;
export class RunMaintenance {
	private cleanupCursor = 0;
	private orphanCursor = 0;
	private cleanupAfter = new Map<string, { at: number; tries: number }>();
	private readonly tasks = new Map<string, Promise<void>>();
	private runsSweptAt = 0;
	private t3ThreadsSweptAt = 0;
	private t3ThreadSweepDue = true;
	private t3ThreadSweep: Promise<void> | undefined;
	private readonly t3ThreadsRefused = new Set<string>();
	private readonly t3ProjectsRefused = new Set<string>();
	private readonly t3DeletesRefused = new Set<string>();
	private readonly openCodeRefused = new Set<string>();
	private runsSweepChanged?: Set<string>;
	/** Measured run directory sizes, kept across restarts in `run-sizes.state`. */
	private runSizes: Record<
		string,
		{ key: string; bytes: number; at: number; failed?: boolean }
	> = {};

	constructor(
		private readonly directory: string,
		private readonly options: Pick<ServeOptions, "repo" | "checkoutCapBytes">,
		private readonly deps: Pick<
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
		try {
			const sizes: unknown = JSON.parse(
				readFileSync(join(directory, "run-sizes.state"), "utf8"),
			);
			if (isRecord(sizes)) this.runSizes = sizes as typeof this.runSizes;
		} catch {}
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
		this.sweepT3Threads(retained);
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
				!this.cleanupDue(row.repo)
			)
				continue;
			this.queueCleanup(row);
			break;
		}
		if (!this.tasks.size) this.reclaimOrphanRun(retained, blockers);
	}
	private refusals = new Map<string, string>();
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
	private cleanupDue(path: string): boolean {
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
	private runReferences(retained: Receipt[]) {
		return {
			referenced: retained.flatMap((row) =>
				row.repo ? [resolve(row.repo)] : [],
			),
			receipted: new Set(retained.map((row) => `${row.itemId}-${row.version}`)),
		};
	}
	/** The run directory names under `runs/`, empty when it cannot be read. */
	private runDirectories(runs: string): string[] {
		try {
			return readdirSync(runs, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name)
				.sort();
		} catch {
			return [];
		}
	}
	/**
	 * A run directory is reclaimable only when no receipt refers to it and no
	 * live or preparing run holds its Work.
	 */
	private orphanRun(
		name: string,
		itemId: string,
		run: string,
		receipted: ReadonlySet<string>,
		referenced: string[],
	): boolean {
		return (
			!receipted.has(name) &&
			!this.runs.running.has(itemId) &&
			!this.runs.preparing.has(itemId) &&
			!this.tasks.has(itemId) &&
			!referenced.some(
				(repo) => repo === resolve(run) || repo.startsWith(resolve(run) + sep),
			)
		);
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
		const names = this.runDirectories(runs);
		const { referenced, receipted } = this.runReferences(retained);
		for (let n = 0; n < names.length; n++) {
			const name = names[this.orphanCursor++ % names.length]!;
			const run = join(runs, name);
			const itemId = name.slice(0, 36);
			if (
				blockers.has(itemId) ||
				!this.orphanRun(name, itemId, run, receipted, referenced) ||
				!this.cleanupDue(run)
			)
				continue;
			this.trackCleanup(itemId, () =>
				this.cleanupOrphanRun(run, itemId).catch((error) =>
					this.log("cleanup-deferred", itemId, String(error)),
				),
			);
			break;
		}
	}
	private async cleanupOrphanRun(
		run: string,
		itemId: string,
		evict = false,
		refused?: (reason: string) => void,
	) {
		let kept = false;
		for (const name of readdirSync(run)) {
			if (!RUN_CHECKOUT_NAME.test(name) && !name.startsWith("repo")) continue;
			// A dispatch that began after this run looked orphaned provisions
			// its checkout here; keep the directory for it.
			if (this.runs.running.has(itemId) || this.runs.preparing.has(itemId))
				return;
			const repo = join(run, name);
			if (
				await this.deps.cleanup(
					this.options.repo,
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
		if (this.runs.running.has(itemId) || this.runs.preparing.has(itemId))
			return;
		this.archiveRun(run, itemId);
	}
	/**
	 * A retry that found its checkout dirty or unlanded got a sibling path
	 * (`repo-2`, `repo-3`, …) and the receipt moved on with it. The earlier
	 * siblings belong to no receipt, so receipt-driven cleanup never visits
	 * them; one Work revision had kept thirty. Each gets the same safe removal:
	 * a checkout with uncommitted or unpushed work, or a live process, stays.
	 */
	private async cleanupUnreferencedCheckouts(
		run: string,
		itemId: string,
		referenced: string[],
		evict: boolean | "completed" = false,
		refused?: (reason: string) => void,
	) {
		for (const name of readdirSync(run)) {
			if (this.runs.running.has(itemId) || this.runs.preparing.has(itemId))
				return;
			const repo = join(run, name);
			if (
				!RUN_CHECKOUT_NAME.test(name) ||
				referenced.includes(resolve(repo)) ||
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
					this.options.repo,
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
	/**
	 * Archives a run folder once no checkout or recovery folder is left in it.
	 * The checkout a receipt names can be removed while a sibling still stands;
	 * when the sibling goes later, nothing else returns to the folder, and the
	 * cap pass kept asking Git to read a checkout that was already gone.
	 */
	private archiveEmptiedRun(run: string, itemId: string, completed = false) {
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
		// Shared blocks may have been counted against the archived folder.
		if (this.runSizes[basename(run)]) this.runSizes = {};
		this.cleanupAfter.delete(run);
		this.cleanupAfter.delete(`completed:${run}`);
		this.log("run-archived", itemId, run);
	}
	/**
	 * `provisionLaneWorktree` moves a folder Git does not know out of the
	 * checkout path into `repo.orphan-*` beside it. They are not Git worktrees, so
	 * no cleanup could ever remove them and their run folder never archived.
	 */
	private async removeStaleRecoveries(run: string, itemId: string) {
		for (const name of readdirSync(run)) {
			if (this.runs.running.has(itemId) || this.runs.preparing.has(itemId))
				return;
			const recovery = join(run, name);
			if (!name.startsWith("repo.orphan-") || !staleFolder(recovery)) continue;
			if (!runFolderSettled(run)) return;
			await rm(recovery, { recursive: true, force: true });
			this.log("recovery-removed", itemId, recovery);
		}
	}
	/** Deletes the oldest archived run folders beyond `ARCHIVED_RUNS_KEPT`. */
	private async trimArchive() {
		const archive = join(this.directory, "archive");
		// An archived name ends with the time it was archived.
		const oldestFirst = this.runDirectories(archive)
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
		for (const { name } of excess) {
			if (this.runs.stopping()) return;
			const runName = name.slice(0, name.lastIndexOf("-"));
			const lock = tryRunFolderLock(this.directory, runName.slice(0, 36));
			if (!lock) continue;
			try {
				if (runRecordOpen(join(this.directory, "runs", runName))) continue;
				await rm(join(archive, name), { recursive: true, force: true });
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
				!this.checkoutCleanupReady(row, true)
			)
				continue;
			try {
				await this.trackCleanup(row.itemId, async () => {
					if (this.checkoutCleanupReady(row) && this.cleanupDue(repo))
						await this.cleanupWorktree(row);
					// A later Attempt may have completed the Work while this
					// receipt still holds a checkout for retry.
					const run = dirname(repo);
					if (
						!existsSync(run) ||
						!this.cleanupDue(`completed:${repo}`) ||
						!(await completedAndLanded(run, row))
					)
						return;
					completedRuns.add(resolve(run));
					await this.cleanupWorktree(row, { completed: true });
					if (!existsSync(repo)) this.cleanupAfter.delete(`completed:${repo}`);
				});
			} catch (error) {
				this.log("cleanup-deferred", row.itemId, String(error));
			}
		}
		const { referenced, receipted } = this.runReferences(retained);
		const byRunName = new Map(
			retained.map((row) => [`${row.itemId}-${row.version}`, row]),
		);
		for (const name of this.runDirectories(runs)) {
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
			const orphan = this.orphanRun(name, itemId, run, receipted, referenced);
			try {
				await this.trackCleanup(itemId, async () => {
					await this.removeStaleRecoveries(run, itemId);
					if (orphan) {
						if (this.cleanupDue(run)) await this.cleanupOrphanRun(run, itemId);
					} else {
						const row = byRunName.get(name);
						const completed =
							completedRuns.has(resolve(run)) ||
							(!!row &&
								this.cleanupDue(`completed:${run}`) &&
								(await completedAndLanded(run, row)));
						await this.cleanupUnreferencedCheckouts(
							run,
							itemId,
							referenced,
							completed ? "completed" : false,
						);
						this.archiveEmptiedRun(run, itemId, completed);
					}
				});
			} catch (error) {
				this.log("cleanup-deferred", itemId, String(error));
			}
		}
		await this.enforceCheckoutCap(retained, blockers, changed);
		this.saveRunSizes(this.runDirectories(runs));
		await this.trimArchive();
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
	/**
	 * A run directory's size. Measuring one reads every file of a checkout
	 * with its dependencies, and a runner with a hundred retained runs spent a
	 * whole core doing that on every sweep. A finished run is measured once and
	 * again only when its directory or receipt changes; a run in progress, or
	 * one whose measurement failed, at most hourly.
	 */
	private async runBytes(
		name: string,
		run: string,
		mtimeMs: number,
		row: Receipt | undefined,
		seen: StorageBlocks,
	): Promise<number> {
		const itemId = name.slice(0, 36);
		const live =
			this.runs.running.has(itemId) ||
			this.runs.preparing.has(itemId) ||
			(!!row?.pid && alive(row.pid));
		const key = [mtimeMs, row?.phase, row?.attemptId, row?.repo, live].join();
		const known = this.runSizes[name];
		if (
			known?.key === key &&
			(!(live || known.failed) || Date.now() - known.at < LIVE_RUN_SIZE_MS)
		)
			return known.bytes;
		try {
			const bytes = await this.deps.directoryBytes(run, seen);
			this.runSizes[name] = { key, bytes, at: Date.now() };
			return bytes;
		} catch (error) {
			if (!existsSync(run)) return 0;
			// A directory too large to measure in time would otherwise cost a
			// full timed-out scan on every sweep. Its last known size stands in
			// until the next hourly try.
			this.runSizes[name] = {
				key,
				bytes: known?.bytes ?? 0,
				at: Date.now(),
				failed: true,
			};
			this.log("run-size-deferred", itemId, String(error));
			return this.runSizes[name].bytes;
		}
	}
	private saveRunSizes(names: string[]) {
		const present = new Set(names);
		for (const name of Object.keys(this.runSizes))
			if (!present.has(name)) delete this.runSizes[name];
		const path = join(this.directory, "run-sizes.state");
		writeFileSync(`${path}.tmp`, JSON.stringify(this.runSizes), {
			mode: 0o600,
		});
		renameSync(`${path}.tmp`, path);
	}
	/**
	 * Keeps `runs/` under the configured cap by evicting removable checkouts,
	 * settled ones oldest first and those a retry may reuse last. Runs a
	 * receipt still protects, live process groups and
	 * checkouts with unpushed commits count toward the total. Protected
	 * checkouts can keep usage above the cap until they are safe to remove.
	 */
	private async enforceCheckoutCap(
		retained: Receipt[],
		blockers: ReadonlyMap<string, string>,
		changed: ReadonlySet<string>,
	) {
		const cap =
			this.options.checkoutCapBytes ?? DEFAULT_LANE_CHECKOUT_CAP_BYTES;
		const runs = join(this.directory, "runs");
		const names = this.runDirectories(runs);
		if (!names.length) return;
		const { referenced, receipted } = this.runReferences(retained);
		const receiptFor = new Map<string, Receipt>();
		for (const row of retained) {
			if (!row.repo || !basename(row.repo).startsWith("repo")) continue;
			const run = resolve(dirname(row.repo));
			if (dirname(run) !== resolve(runs)) continue;
			const name = basename(run);
			const existing = receiptFor.get(name);
			if (!existing || row.version > existing.version)
				receiptFor.set(name, row);
		}
		let total = 0;
		const candidates: Array<{
			name: string;
			run: string;
			path: string;
			itemId: string;
			at: number;
			size: number;
			/** A retry may reuse it; evicted only after every settled folder. */
			retry: boolean;
			remove: (refused: (reason: string) => void) => Promise<void>;
		}> = [];
		const held = new Map<string, { itemId: string; reason: string }>();
		const hold = (name: string, itemId: string, reason: string) =>
			held.set(name, { itemId, reason });
		// Share the allocation scan across run folders.
		const seen = new StorageBlocks();
		for (const name of names) {
			if (this.runs.stopping()) return;
			const run = join(runs, name);
			const row = receiptFor.get(name);
			let at: number;
			let size: number;
			try {
				at = statSync(run).mtimeMs;
				size = await this.runBytes(name, run, at, row, seen);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT")
					this.log("run-size-deferred", name.slice(0, 36), String(error));
				continue;
			}
			// A terminal cleanup can archive this folder during measurement.
			if (!existsSync(run)) continue;
			total += size;
			const itemId = name.slice(0, 36);
			if (blockers.has(itemId)) {
				hold(name, itemId, "protected: receipt needs repair");
				continue;
			}
			if (row) {
				if (!this.checkoutCleanupReady(row, true)) {
					hold(
						name,
						itemId,
						`protected: phase ${row.phase}${row.pid && alive(row.pid) ? ", process alive" : ""}${row.pendingCommitProof !== undefined ? ", proof pending" : ""}${row.admissionState === "unknown" ? ", admission unknown" : ""}`,
					);
				} else
					candidates.push({
						name,
						run,
						path: row.repo!,
						itemId: row.itemId,
						at,
						size,
						retry: !this.checkoutCleanupReady(row),
						// Earlier tries of this revision left sibling checkouts no
						// receipt names; under the cap they are evicted the same way.
						remove: async (refused) => {
							await this.cleanupWorktree(row, { retained: true, refused });
							if (!existsSync(run)) return;
							await this.cleanupUnreferencedCheckouts(
								run,
								row.itemId,
								referenced,
								true,
								refused,
							);
							if (
								!this.runs.running.has(row.itemId) &&
								!this.runs.preparing.has(row.itemId)
							)
								this.archiveEmptiedRun(run, row.itemId);
						},
					});
			} else if (!this.orphanRun(name, itemId, run, receipted, referenced)) {
				// A receipt that names no checkout here (a held or failed
				// admission drops `repo`) never reuses the checkouts left in the
				// folder, so under the cap they are evicted like retry siblings.
				const stray =
					receipted.has(name) &&
					!this.runs.running.has(itemId) &&
					!this.runs.preparing.has(itemId) &&
					!this.tasks.has(itemId) &&
					!referenced.some(
						(repo) =>
							repo === resolve(run) || repo.startsWith(resolve(run) + sep),
					) &&
					readdirSync(run).some((entry) => RUN_CHECKOUT_NAME.test(entry));
				if (!stray)
					hold(name, itemId, "protected: a live run or receipt refers to it");
				else
					candidates.push({
						name,
						run,
						// The run folder, not the checkout: the removal books each
						// checkout's own eviction backoff.
						path: run,
						itemId,
						at,
						size,
						retry: false,
						remove: async (refused) => {
							await this.cleanupUnreferencedCheckouts(
								run,
								itemId,
								referenced,
								true,
								refused,
							);
							if (
								!this.runs.running.has(itemId) &&
								!this.runs.preparing.has(itemId)
							)
								this.archiveEmptiedRun(run, itemId);
						},
					});
			} else {
				candidates.push({
					name,
					run,
					path: run,
					itemId,
					at,
					size,
					retry: false,
					remove: (refused) =>
						this.cleanupOrphanRun(run, itemId, true, refused),
				});
			}
		}
		if (total <= cap) return;
		const retries = candidates.filter((candidate) => candidate.retry).length;
		this.log(
			"checkout-cap",
			undefined,
			`runs/ holds ${(total / 1024 ** 3).toFixed(1)} GB, above the ${(cap / 1024 ** 3).toFixed(1)} GB retained-checkout cap; ${candidates.length} of ${names.length} run folders may be evicted, settled ones oldest first, then the ${retries} a retry may reuse`,
		);
		candidates.sort((a, b) => Number(a.retry) - Number(b.retry) || a.at - b.at);
		for (const candidate of candidates) {
			if (this.runs.stopping() || total <= cap) break;
			if (
				this.runs.running.has(candidate.itemId) ||
				this.runs.preparing.has(candidate.itemId) ||
				this.tasks.has(candidate.itemId) ||
				changed.has(candidate.itemId)
			)
				continue;
			// An eviction that was refused is not tried again until its backoff
			// ends. The backoff is its own: the ordinary cleanup above visits the
			// same checkout first on every sweep, and sharing one booking meant
			// a checkout it had refused was never offered for eviction at all.
			const eviction = `evict:${candidate.path}`;
			if (!this.cleanupDue(eviction)) {
				hold(
					candidate.name,
					candidate.itemId,
					`waiting for its retry backoff${this.refusals.has(candidate.path) ? `; last refused: ${this.refusals.get(candidate.path)}` : ""}`,
				);
				continue;
			}
			try {
				await this.trackCleanup(candidate.itemId, () =>
					candidate.remove((reason) =>
						hold(candidate.name, candidate.itemId, `refused: ${reason}`),
					),
				);
			} catch (error) {
				hold(candidate.name, candidate.itemId, `failed: ${String(error)}`);
				this.log("cleanup-deferred", candidate.itemId, String(error));
				continue;
			}
			if (existsSync(candidate.run) && !held.has(candidate.name))
				hold(
					candidate.name,
					candidate.itemId,
					"refused: it still has a checkout inside",
				);
			if (!existsSync(candidate.run)) {
				this.cleanupAfter.delete(eviction);
				// The removed folder may have been the first member the shared
				// measurement credited with a clone family's blocks; the cached
				// sizes of the survivors no longer add up, so measure again.
				this.runSizes = {};
				total -= candidate.size;
				this.log(
					"checkout-evicted",
					candidate.itemId,
					`${candidate.run} released ${(candidate.size / 1024 ** 3).toFixed(1)} GB; ${(total / 1024 ** 3).toFixed(1)} GB retained`,
				);
			}
		}
		if (total > cap) {
			for (const candidate of candidates)
				if (existsSync(candidate.run) && !held.has(candidate.name))
					hold(
						candidate.name,
						candidate.itemId,
						"not reached before the cap was met",
					);
			for (const [name, { itemId, reason }] of held)
				this.log("checkout-held", itemId, `${name}: ${reason}`);
			this.log(
				"checkout-cap-held",
				undefined,
				`${(total / 1024 ** 3).toFixed(1)} GB still retained: ${candidates.filter((candidate) => existsSync(candidate.run)).length} removable run folders refused removal or wait for their next try and ${names.length - candidates.length} are running, awaiting proof or protected; each folder's reason is in the checkout-held lines above`,
			);
		}
	}
	/** Called when a run ends: its checkout and its T3 thread are both due. */
	scheduleCleanup(receipt: Receipt, ownRun = false) {
		this.t3ThreadSweepDue = true;
		this.queueCleanup(receipt, ownRun);
	}
	private queueCleanup(receipt: Receipt, ownRun = false) {
		if (this.tasks.has(receipt.itemId)) return;
		this.trackCleanup(
			receipt.itemId,
			() =>
				this.cleanupWorktree(receipt, { ownRun }).catch((error) =>
					this.log("cleanup-deferred", receipt.itemId, String(error)),
				),
			ownRun,
		);
	}
	/**
	 * Archive the T3 threads of ended runs, so the T3 host's store stops growing
	 * with every run. Runs after a run ends, and in batches for an older backlog.
	 * Archiving keeps each transcript; the T3 host hides the thread from its list.
	 * The same sweep removes projects an older runner registered for run folders.
	 */
	private sweepT3Threads(retained: Receipt[]) {
		if (this.t3ThreadSweep || this.runs.stopping()) return;
		// A runner whose runs never used a T3 thread has none of its own to archive.
		if (!retained.some((row) => row.session?.startsWith("t3:"))) return;
		const since = Date.now() - this.t3ThreadsSweptAt;
		if (!this.t3ThreadSweepDue && since < T3_THREAD_SWEEP_INTERVAL_MS) return;
		this.t3ThreadSweepDue = false;
		const holdsWork = (itemId: string) =>
			this.runs.running.has(itemId) || this.runs.preparing.has(itemId);
		const context = {
			directory: this.directory,
			receipts: retained,
			holdsWork,
		};
		this.t3ThreadSweep = archiveEndedT3Threads(this.deps.t3Threads, {
			...context,
			refused: this.t3ThreadsRefused,
		})
			.then(async ({ archived, remaining: threadsLeft }) => {
				if (archived)
					this.log(
						"t3-threads-archived",
						undefined,
						`${archived} ended runs' threads archived; ${threadsLeft} remain`,
					);
				const pruned = await pruneArchivedT3Checkpoints(
					this.options.repo,
					this.deps.t3Threads,
					context,
				);
				if (pruned)
					this.log(
						"t3-checkpoints-pruned",
						undefined,
						`${pruned} checkpoint refs removed`,
					);
				const projects = await removeRunT3Projects(this.deps.t3Threads, {
					directory: this.directory,
					holdsWork,
					refused: this.t3ProjectsRefused,
				});
				if (projects.removed)
					this.log(
						"t3-projects-removed",
						undefined,
						`${projects.removed} ended run folders' projects removed; ${projects.remaining} remain`,
					);
				// Deleting rewrites the stores that live runs write to, so only
				// an idle runner does it.
				let aged = 0;
				if (!this.runs.running.size && !this.runs.preparing.size) {
					const deleted = await deleteAgedT3Threads(this.deps.t3Threads, {
						...context,
						refused: this.t3DeletesRefused,
					});
					if (deleted.deleted)
						this.log(
							"t3-threads-deleted",
							undefined,
							`${deleted.deleted} archived runs' threads deleted; ${deleted.remaining} remain`,
						);
					const sessions = await pruneOpenCodeSessions(
						sharedOpenCodeDatabase(),
						{ ...context, refused: this.openCodeRefused },
					).catch((error) => {
						this.log("opencode-sessions-deferred", undefined, String(error));
						return { deleted: 0, remaining: 0 };
					});
					if (sessions.deleted)
						this.log(
							"opencode-sessions-deleted",
							undefined,
							`${sessions.deleted} ended runs' OpenCode sessions deleted; ${sessions.remaining} remain`,
						);
					aged = deleted.remaining + sessions.remaining;
				}
				return threadsLeft + projects.remaining + aged;
			})
			.then((remaining) => {
				// Work off a backlog a batch a minute instead of every ten.
				if (remaining)
					this.t3ThreadsSweptAt =
						Date.now() -
						T3_THREAD_SWEEP_INTERVAL_MS +
						T3_THREAD_BACKLOG_INTERVAL_MS;
				else this.t3ThreadsSweptAt = Date.now();
			})
			.catch((error) => {
				this.t3ThreadsSweptAt = Date.now();
				this.log("t3-threads-archive-deferred", undefined, String(error));
			})
			.finally(() => {
				this.t3ThreadSweep = undefined;
			});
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
	/**
	 * A checkout may be removed once its run is terminal, admission is resolved,
	 * proof collection and reporting finished, and no live process owns it.
	 * Terminal Attempts save remaining work in Git refs before removal. Cap
	 * pressure may also evict a checkout retained for a retry (`retained`),
	 * including a failed run's checkout kept for the next try.
	 */
	private checkoutCleanupReady(receipt: Receipt, retained = false): boolean {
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
	private async cleanupWorktree(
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
		if (
			!ownRun &&
			(this.runs.running.has(receipt.itemId) ||
				this.runs.preparing.has(receipt.itemId))
		)
			return;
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
				receipt.sourceRepo ?? this.options.repo,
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
