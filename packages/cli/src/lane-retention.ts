import {
	existsSync,
	lstatSync,
	readdirSync,
	realpathSync,
	renameSync,
	statSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { diskUsageYielding, StorageBlocks } from "./storage-blocks";
import {
	runFolderSettled,
	runRecordOpen,
	tryRunFolderLock,
} from "./lane-run-guard";
import { pruneDependencySeeds } from "./lane-dependency-seed";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import {
	PRESSURE_HEADROOM_BYTES,
	statfsFreeBytes,
} from "./lane-retention-disk";
import { git, pruneEvictedRefs } from "./lane-retention-git";
import { measureHeldFolders } from "./lane-retention-held";
import { readRetentionLiveness } from "./lane-retention-liveness";
import {
	LANE_LOG,
	type Rotation,
	rotateLogs,
	SERVICE_LOG,
} from "./lane-retention-logs";
import type {
	HeldReason,
	HeldRunFolder,
	RetentionOptions,
	RetentionReport,
} from "./lane-retention-report";
import {
	compactRegenerableDirs,
	createRestorePoint,
	removeExpiredCheckout,
	restorePointsDir,
	stashRunFolder,
	worktreeSource,
} from "./lane-retention-restore";
import {
	alive,
	EXPIRED_SUFFIX,
	newestActivity,
	pathInUse,
	planRunner,
	pressureSettledTime,
	runDirectories,
	runnerSources,
	RUN_CHECKOUT,
	settledTime,
	type RunReceipt,
} from "./lane-retention-runs";
import { readRetentionConfig, tedixConfigDir } from "./lane-retention-config";
import { UUID_RE } from "./work-identity";

/**
 * Automatic cleanup of what runners leave under `~/.tedix`: regenerable
 * folders inside settled run worktrees are compacted an hour after a run
 * goes quiet, whole run folders expire three days after settling or seven
 * days idle (unpushed commits first land in a restore point kept 90 days),
 * and per-lane, runner and supervisor logs rotate at a size cap. Near the
 * runner's free-disk floor, settled run folders expire early, oldest first.
 * Every threshold lives in `~/.tedix/retention.json`.
 */

/**
 * One retention pass over `~/.tedix`: compaction, expiry, log rotation,
 * archive aging and restore-point pruning.
 */
export async function runRetention({
	readers,
	env = process.env,
	configDir = tedixConfigDir(env),
	now = Date.now(),
	apply = true,
	inUseCheckout,
	freeDiskBytes = statfsFreeBytes,
	deadline = Number.POSITIVE_INFINITY,
	progress = () => {},
	measureHeld = () => true,
}: RetentionOptions = {}): Promise<RetentionReport> {
	const config = readRetentionConfig(env, configDir);
	const report: RetentionReport = {
		compactedDirs: 0,
		compactedBytes: 0,
		expiredRuns: 0,
		expiredBytes: 0,
		restorePoints: 0,
		rotatedFiles: 0,
		rotatedBytes: 0,
		archivesDeleted: 0,
		archivesBytes: 0,
		restorePointsPruned: 0,
		restorePointsBytes: 0,
		evictedRefsPruned: 0,
		deferred: 0,
		protectedRuns: [],
		errors: [],
	};
	const reportEntryError = (name: string, error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		report.errors.push(`${name}: ${message.slice(0, 200)}`);
	};
	const dispatchersDir = join(configDir, "dispatchers");
	const runners = runDirectories(dispatchersDir).map((name) =>
		join(dispatchersDir, name),
	);
	const { busy, canIgnoreCwd, endedTime } = await readRetentionLiveness(
		runners,
		{ ...env, TEDIX_CONFIG_DIR: configDir },
		readers,
	);

	const blocks = new StorageBlocks(true);
	const countRotations = (rotations: Rotation[]) => {
		for (const rotation of rotations) {
			if (!rotation.rotated) continue;
			report.rotatedFiles++;
			report.rotatedBytes += rotation.freed;
		}
	};
	const rotateTurnLogs = (runDir: string, dirs: string[]) => {
		for (const child of dirs) {
			if (!RUN_CHECKOUT.test(child) && child !== ".compact-trash")
				countRotations(
					rotateLogs(join(runDir, child), LANE_LOG, config, apply),
				);
		}
	};
	// The supervisor keeps running while it cleans: scans and deletions of
	// run folders yield to its event loop instead of holding it for minutes.
	// A dry run's estimate stops at the deadline and undercounts.
	const measure = async (path: string, skip?: Set<string>) =>
		(await diskUsageYielding(path, blocks, skip, true, deadline)).bytes;
	const probe = existsSync(dispatchersDir) ? dispatchersDir : configDir;
	const freeNow = () => freeDiskBytes(probe);
	/**
	 * Bytes a removal frees. An applied pass reads the change in free disk:
	 * walking each run folder's dependency files first took minutes per run,
	 * and a pass over 144 runs did not finish. A dry run walks to estimate.
	 */
	const reclaim = async (path: string, remove: () => Promise<unknown>) => {
		if (!apply) return measure(path);
		const before = freeNow();
		await remove();
		return Math.max(0, freeNow() - before);
	};
	const sources = new Set(
		runnerSources(configDir).map((repo) => resolve(repo)),
	);
	const outOfTime = () => {
		if (Date.now() < deadline) return false;
		report.deferred++;
		return true;
	};
	/**
	 * Saves a restore point for what each checkout holds uniquely, then
	 * removes the run folder. Returns the bytes freed, or why it was kept.
	 * Under `pressure` a checkout kept for a retry goes too; the retry
	 * restores the saved work. An `abandoned` run's folder goes even when a
	 * process still sits in it.
	 */
	const expireRun = async (
		runsDir: string,
		name: string,
		runDir: string,
		dirs: string[],
		plannedCompaction: Set<string>,
		pressure = false,
		abandoned = false,
	): Promise<number | { kept: string }> => {
		const unconfirmed = { kept: "run is not settled or is retained for retry" };
		const settled = () => {
			if (runFolderSettled(runDir, pressure, endedTime)) return true;
			report.protectedRuns.push(`${name}: ${unconfirmed.kept}`);
			return false;
		};
		if (!settled()) return unconfirmed;
		const skip = new Set(plannedCompaction);
		const checkouts: { path: string; source: string }[] = [];
		const stash: string[] = [];
		for (const child of dirs) {
			if (!RUN_CHECKOUT.test(child)) continue;
			const checkout = join(runDir, child);
			if (existsSync(join(checkout, ".git"))) {
				const source = await worktreeSource(checkout);
				if (!source || !(await git(checkout, ["rev-parse", "HEAD"])).ok)
					throw new Error(`Cannot read Git worktree ${child}`);
				sources.add(source);
				if (apply && (await createRestorePoint(checkout, name, configDir)))
					report.restorePoints++;
				checkouts.push({ path: checkout, source });
			} else if (readdirSync(checkout).length) {
				skip.add(checkout);
				stash.push(checkout);
			}
		}
		const before = apply ? freeNow() : 0;
		const estimate = apply ? 0 : await measure(runDir, skip);
		if (apply) {
			for (const { path, source } of checkouts) {
				let kept = `${basename(path)}: the checkout must be kept`;
				if (
					!(await removeExpiredCheckout(
						path,
						source,
						(reason) => {
							kept = `${basename(path)}: ${reason}`;
							report.protectedRuns.push(`${name}: ${kept}`);
						},
						abandoned && !inUseCheckout ? () => false : inUseCheckout,
						pressure,
						endedTime,
					))
				)
					return { kept };
			}
			if (!settled()) return unconfirmed;
			for (const path of stash) {
				stashRunFolder(path, name, configDir, now);
				report.restorePoints++;
			}
			if (!settled()) return unconfirmed;
			const expired = join(runsDir, `${name}.expired-${now}`);
			renameSync(runDir, expired);
			await rm(expired, { recursive: true, force: true });
		}
		const bytes = apply ? Math.max(0, freeNow() - before) : estimate;
		report.expiredRuns++;
		report.expiredBytes += bytes;
		return bytes;
	};
	const pressureCandidates: {
		runsDir: string;
		name: string;
		runDir: string;
		settledAt: number;
		receipt?: RunReceipt;
	}[] = [];
	/**
	 * A thread or shell whose working directory is still in an ended run's
	 * folder holds it for a day under disk pressure, no longer: its Work is
	 * saved first, like any expired run's.
	 */
	const abandonedAfterMs = 24 * 60 * 60_000;
	const abandoned = (
		runDir: string,
		receipt: RunReceipt | undefined,
		ended: number,
	) =>
		now - ended >= abandonedAfterMs &&
		canIgnoreCwd(runDir, receipt) &&
		now - newestActivity(runDir) >= config.compactAfterMs;
	/** Run folders the pressure pass keeps, by path, and why. */
	const pressureKept = new Map<
		string,
		{ runsDir: string; name: string; reason: HeldReason; detail?: string }
	>();
	for (const dispatcherDir of runners) {
		const plan = planRunner(dispatcherDir, endedTime);
		for (const name of runDirectories(plan.runsDir)) {
			const runDir = join(plan.runsDir, name);
			if (EXPIRED_SUFFIX.test(name)) continue;
			const receipt = plan.receipts.get(name);
			const keep = (reason: HeldReason, detail?: string) =>
				pressureKept.set(runDir, {
					runsDir: plan.runsDir,
					name,
					reason,
					detail,
				});
			if (
				busy(runDir, receipt) ||
				plan.liveNames.has(name) ||
				plan.liveRunDirs.has(resolve(runDir))
			) {
				keep(
					"live",
					[
						busy(runDir, receipt) && "host thread busy",
						receipt?.phase && `phase ${receipt.phase}`,
						receipt?.pid !== undefined &&
							(alive(receipt.pid) ? "process running" : "process gone"),
					]
						.filter(Boolean)
						.join(", ") || undefined,
				);
				continue;
			}
			const settledAt = pressureSettledTime(receipt);
			if (settledAt !== undefined)
				pressureCandidates.push({
					runsDir: plan.runsDir,
					name,
					runDir,
					settledAt,
					receipt,
				});
			else
				keep(
					"unsettled",
					receipt
						? `phase ${receipt.phase ?? "unknown"}${receipt.outcome ? `, outcome ${receipt.outcome}` : ""}`
						: "no receipt",
				);
		}
	}
	/** Run folders the pressure pass already expired (planned, in a dry run). */
	const relieved = new Set<string>();
	/**
	 * When free disk is within the headroom of the admission floor, expire
	 * settled run folders before their deadline, oldest first, until the
	 * headroom is back, including checkouts kept for a retry. Unpushed and
	 * uncommitted work is saved first, exactly as for a run past its deadline.
	 */
	const relieveDiskPressure = async () => {
		const { MIN_FREE_DISK_BYTES } = await import("./lane-worktree");
		const target = MIN_FREE_DISK_BYTES + PRESSURE_HEADROOM_BYTES;
		const planned = () =>
			apply
				? 0
				: report.compactedBytes + report.expiredBytes + report.archivesBytes;
		const free = () => freeNow() + planned();
		const freeBefore = free();
		if (freeBefore >= target) return;
		const pressure: NonNullable<RetentionReport["pressure"]> = {
			freeBefore,
			freeAfter: freeBefore,
			target,
			expiredRuns: 0,
			expiredBytes: 0,
		};
		report.pressure = pressure;
		pressureCandidates.sort((a, b) => a.settledAt - b.settledAt);
		for (const {
			runsDir,
			name,
			runDir,
			settledAt,
			receipt,
		} of pressureCandidates) {
			if (pressure.freeAfter >= target) break;
			let lock;
			const keep = (reason: HeldReason, detail: string) =>
				pressureKept.set(runDir, { runsDir, name, reason, detail });
			if (outOfTime()) {
				keep("deferred", "time budget reached");
				continue;
			}
			progress(`expiring ${name} under disk pressure`);
			try {
				if (
					apply &&
					!(lock = tryRunFolderLock(dirname(runsDir), name.slice(0, 36)))
				) {
					keep("protected", "another process holds its run lock");
					continue;
				}
				const ignoreCwd = abandoned(runDir, receipt, settledAt);
				if (!ignoreCwd && (await pathInUse(runDir))) {
					report.protectedRuns.push(`${name}: a process still uses it`);
					keep("protected", "a process still uses it");
					continue;
				}
				const bytes = await expireRun(
					runsDir,
					name,
					runDir,
					runDirectories(runDir),
					new Set(),
					true,
					ignoreCwd,
				);
				if (typeof bytes !== "number") {
					keep("protected", bytes.kept);
					continue;
				}
				relieved.add(runDir);
				pressure.expiredRuns++;
				pressure.expiredBytes += bytes;
			} catch (error) {
				const message = (error as Error).message?.slice(0, 200);
				report.errors.push(`${name}: ${message}`);
				keep("error", message);
			} finally {
				lock?.release();
			}
			pressure.freeAfter = free();
		}
		if (pressure.freeAfter >= target) return;
		const kept = [...pressureKept].map(
			([runDir, { runsDir, name, reason, detail }]) => ({
				runDir,
				folder: {
					runner: basename(dirname(runsDir)),
					name,
					reason,
					...(detail ? { detail } : {}),
					bytes: 0,
				} as HeldRunFolder,
			}),
		);
		pressure.held = kept.map(({ folder }) => folder);
		if (!measureHeld(pressure)) return;
		progress("measuring what disk pressure could not expire");
		const partial = await measureHeldFolders(kept, pressureKept);
		pressure.held.sort((a, b) => b.bytes - a.bytes);
		pressure.heldPartial = partial;
	};
	// Oldest settled runs go first when the disk is short: a sweep over every
	// run folder can take longer than the disk has.
	progress("checking free disk");
	await relieveDiskPressure();
	for (const dispatcherDir of runners) {
		const plan = planRunner(dispatcherDir, endedTime);
		const archiveDir = join(dispatcherDir, "archive");
		for (const name of runDirectories(plan.runsDir)) {
			const runDir = join(plan.runsDir, name);
			let lock;
			if (relieved.has(runDir)) continue;
			if (outOfTime()) continue;
			progress(`run folder ${name}`);
			try {
				if (EXPIRED_SUFFIX.test(name)) {
					const originalName = name.replace(EXPIRED_SUFFIX, "");
					const originalRun = join(plan.runsDir, originalName);
					if (
						apply &&
						!(lock = tryRunFolderLock(dispatcherDir, originalName.slice(0, 36)))
					)
						continue;
					let protectedReason: string | undefined;
					let removed = false;
					const bytes = await reclaim(runDir, async () => {
						if (apply && runRecordOpen(originalRun)) {
							protectedReason = "run is not settled or is retained for retry";
							return;
						}
						if (apply && (await pathInUse(runDir))) {
							protectedReason = "a process still uses it";
							return;
						}
						if (apply && runRecordOpen(originalRun)) {
							protectedReason = "run is not settled or is retained for retry";
							return;
						}
						await rm(runDir, { recursive: true, force: true });
						removed = true;
					});
					if (apply && !removed) {
						if (protectedReason)
							report.protectedRuns.push(`${name}: ${protectedReason}`);
						continue;
					}
					report.expiredRuns++;
					report.expiredBytes += bytes;
					continue;
				}
				if (plan.liveNames.has(name) || plan.liveRunDirs.has(resolve(runDir)))
					continue;
				const receipt = plan.receipts.get(name);
				if (!receipt || busy(runDir, receipt)) continue;
				const settledAt = settledTime(receipt);
				const endedAt = pressureSettledTime(receipt);
				const activity =
					settledAt ??
					Math.max(newestActivity(runDir), endedAt ?? receipt.mtimeMs);
				const compact = now - activity >= config.compactAfterMs;
				const expire =
					settledAt !== undefined
						? now - settledAt >= config.expireAfterMs
						: now - activity >= config.idleMs;
				if (compact || expire) {
					if (
						apply &&
						!(lock = tryRunFolderLock(dispatcherDir, name.slice(0, 36)))
					)
						continue;
					if (!runFolderSettled(runDir, false, endedTime)) continue;
					if (
						!(endedAt !== undefined && abandoned(runDir, receipt, endedAt)) &&
						(await pathInUse(runDir))
					) {
						report.protectedRuns.push(`${name}: a process still uses it`);
						continue;
					}
				}
				const dirs = runDirectories(runDir);
				const plannedCompaction = new Set<string>();
				if (compact) {
					const trash = join(runDir, ".compact-trash");
					if (existsSync(trash)) {
						report.compactedBytes += await reclaim(trash, () =>
							rm(trash, { recursive: true, force: true }),
						);
						if (!apply) plannedCompaction.add(trash);
					}
					for (const child of dirs) {
						const checkout = join(runDir, child);
						if (
							!RUN_CHECKOUT.test(child) ||
							!existsSync(join(checkout, ".git"))
						)
							continue;
						// Keep what check scripts installed (nested projects such as
						// CMS templates) so the next run clones it instead, then move
						// the dependency folders aside rather than delete each file.
						if (apply)
							try {
								await runDependencySeedJob("save-nested", checkout, configDir);
								await runDependencySeedJob("recycle", checkout, configDir);
							} catch {}
						const result = await compactRegenerableDirs(
							checkout,
							runDir,
							apply,
							blocks,
							plannedCompaction,
							freeNow,
							deadline,
						);
						report.compactedDirs += result.dirs;
						report.compactedBytes += result.bytes;
					}
				}
				if (expire) {
					await expireRun(plan.runsDir, name, runDir, dirs, plannedCompaction);
					continue;
				}
				rotateTurnLogs(runDir, dirs);
			} catch (error) {
				reportEntryError(name, error);
			} finally {
				lock?.release();
			}
		}

		for (const name of runDirectories(archiveDir)) {
			let lock;
			try {
				const path = join(archiveDir, name);
				const separator = UUID_RE.test(name) ? -1 : name.lastIndexOf("-");
				const stamp = separator < 0 ? 0 : Number(name.slice(separator + 1));
				const runName = separator < 0 ? name : name.slice(0, separator);
				const receipt = plan.receipts.get(runName);
				const settledAt = settledTime(receipt);
				const expiresAt =
					settledAt === undefined
						? (stamp > 0 ? stamp : statSync(path).mtimeMs) +
							config.archiveMaxAgeMs
						: settledAt + config.expireAfterMs;
				if (now < expiresAt) {
					rotateTurnLogs(path, runDirectories(path));
					continue;
				}
				if (outOfTime()) continue;
				progress(`archive ${name}`);
				if (apply) {
					lock = tryRunFolderLock(dispatcherDir, runName.slice(0, 36));
					if (!lock) continue;
				}
				const runDir = join(plan.runsDir, runName);
				if (apply && runRecordOpen(runDir)) continue;
				if (await pathInUse(path)) continue;
				if (apply && runRecordOpen(runDir)) continue;
				report.archivesBytes += await reclaim(path, () =>
					rm(path, { recursive: true, force: true }),
				);
				report.archivesDeleted++;
			} catch (error) {
				reportEntryError(name, error);
			} finally {
				lock?.release();
			}
		}
	}

	progress("rotating logs");
	countRotations(rotateLogs(configDir, SERVICE_LOG, config, apply));
	pruneDependencySeeds(configDir, now, config.expireAfterMs, apply);

	const pointsDir = restorePointsDir(configDir);
	if (existsSync(pointsDir)) {
		for (const name of readdirSync(pointsDir)) {
			try {
				const path = join(pointsDir, name);
				const stat = lstatSync(path);
				if (now - stat.mtimeMs < config.restoreKeepMs) continue;
				if (outOfTime()) continue;
				progress(`restore point ${name}`);
				report.restorePointsBytes += await reclaim(path, () =>
					rm(path, { recursive: true, force: true }),
				);
				report.restorePointsPruned++;
			} catch (error) {
				reportEntryError(name, error);
			}
		}
	}
	const repos = new Set<string>();
	for (const source of sources) {
		try {
			repos.add(realpathSync(source));
		} catch {}
	}
	for (const source of repos) {
		if (outOfTime()) continue;
		progress(`evicted refs ${source}`);
		report.evictedRefsPruned += await pruneEvictedRefs(
			source,
			now,
			config.restoreKeepMs,
			apply,
		);
	}
	return report;
}
