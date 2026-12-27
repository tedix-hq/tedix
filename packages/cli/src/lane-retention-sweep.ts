import { readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { RetentionConfig } from "./lane-retention-config";
import type { RetentionDisk } from "./lane-retention-disk";
import { measureHeldFolders } from "./lane-retention-held";
import {
	inspectArchiveAge,
	inspectPressureRuns,
	inspectRunAge,
} from "./lane-retention-inspection";
import type { readRetentionLiveness } from "./lane-retention-liveness";
import type { RetentionPruner } from "./lane-retention-prune";
import type {
	HeldReason,
	HeldRunFolder,
	RetentionReport,
} from "./lane-retention-report";
import {
	EXPIRED_SUFFIX,
	pathInUse,
	planRunner,
	runDirectories,
	RUN_CHECKOUT,
} from "./lane-retention-runs";
import {
	deferredPreparation,
	runFolderDeferred,
	runFolderSettled,
	runRecordOpen,
	tryRunFolderLock,
} from "./lane-run-guard";
import { git } from "./lane-retention-git";
import { withLaneWorktreeLock } from "./lane-git-locks";
import { laneCheckoutInterrupted } from "./lane-git";
import {
	canonicalPath,
	LANE_WORKTREE_LOCK_REASON,
	lockLaneWorktreeArgs,
} from "./lane-worktree-registration";
import { FileLockBusyError } from "./local-file-lock";

interface SweepOptions {
	runners: string[];
	liveness: Awaited<ReturnType<typeof readRetentionLiveness>>;
	config: RetentionConfig;
	now: number;
	deadline: number;
	apply: boolean;
	disk: RetentionDisk;
	pruner: RetentionPruner;
	report: RetentionReport;
	outOfTime: () => boolean;
	takeItem: () => boolean;
	pressureFree: () => number;
	progress: (step: string) => void;
	measureHeld: (pressure: NonNullable<RetentionReport["pressure"]>) => boolean;
	rotateTurnLogs: (runDir: string, dirs: string[]) => void;
	reportEntryError: (name: string, error: unknown) => void;
}

export async function sweepRunFolders({
	runners,
	liveness: { busy, endedTime },
	config,
	now,
	deadline,
	apply,
	disk: { reclaim },
	pruner: {
		compactInterruptedRemovals,
		compactRun,
		expireRun,
		pruneExpiredFolder,
	},
	report,
	outOfTime,
	takeItem,
	pressureFree,
	progress,
	measureHeld,
	rotateTurnLogs,
	reportEntryError,
}: SweepOptions) {
	const { pressureCandidates, deferredRuns, pressureKept } =
		inspectPressureRuns(runners, busy, endedTime);
	/** Run folders already expired or deferred by the pressure pass. */
	const handledUnderPressure = new Set<string>();
	const visited = new Set<string>();
	async function reconcilePreparation(
		runDir: string,
		needsSpace: () => boolean,
	) {
		const prepared = deferredPreparation(runDir);
		if (!prepared || visited.has(runDir)) return;
		visited.add(runDir);
		for (const child of runDirectories(runDir)) {
			if (outOfTime() || !needsSpace()) break;
			const path = join(runDir, child);
			if (path === prepared.repo || !/^repo(?:-\d+)*$/.test(child)) continue;
			const { source } = prepared;
			const disposable = async () => {
				const list = await git(source, [
					"worktree",
					"list",
					"--porcelain",
					"-z",
				]);
				const registered =
					list.ok &&
					list.stdout.split("\0\0").some((block) => {
						const lines = block.split("\0");
						return (
							lines[0] === `worktree ${canonicalPath(path)}` &&
							lines.includes("detached") &&
							lines.includes(`locked ${LANE_WORKTREE_LOCK_REASON}`)
						);
					});
				if (!registered || (await laneCheckoutInterrupted(path))) return false;
				const status = await git(path, [
					"status",
					"--porcelain",
					"--ignored",
					"--untracked-files=normal",
					"--ignore-submodules=none",
				]);
				return (
					status.ok &&
					!status.stdout &&
					(
						await git(path, [
							"merge-base",
							"--is-ancestor",
							"HEAD",
							"refs/remotes/origin/main",
						])
					).ok
				);
			};
			if (!(await disposable())) continue;
			if (!takeItem()) return;
			report.compactedBytes += await reclaim(path, () =>
				withLaneWorktreeLock(source, "remove unused preparation", async () => {
					if (
						(await pathInUse(runDir)) ||
						!(await disposable()) ||
						!runFolderDeferred(runDir, (row) => busy(runDir, row)) ||
						deferredPreparation(runDir)?.repo !== prepared.repo
					)
						throw new Error("Preparation changed during cleanup");
					if (!(await git(source, ["worktree", "unlock", path])).ok)
						throw new Error("Cannot unlock unused preparation");
					if (!(await git(source, ["worktree", "remove", path])).ok) {
						await git(source, lockLaneWorktreeArgs(path));
						throw new Error("Cannot remove unused preparation");
					}
				}),
			);
			report.compactedDirs++;
		}
	}
	const compactDeferredRuns = async (needsSpace: () => boolean) => {
		for (const { runDir, dispatcherDir, name } of deferredRuns) {
			if (!needsSpace() || outOfTime()) break;
			let lock;
			try {
				if (
					apply &&
					!(lock = tryRunFolderLock(dispatcherDir, name.slice(0, 36)))
				)
					continue;
				if (
					!runFolderDeferred(runDir, (row) => busy(runDir, row)) ||
					(await pathInUse(runDir))
				)
					continue;
				progress(`compacting deferred run ${name} under disk pressure`);
				await compactRun(runDir, runDirectories(runDir), needsSpace);
				await reconcilePreparation(runDir, needsSpace);
			} catch (error) {
				reportEntryError(name, error);
			} finally {
				lock?.release();
			}
		}
	};
	/**
	 * When free disk is within the headroom of the admission floor, expire
	 * settled run folders before their deadline, oldest first, until the
	 * headroom is back, including checkouts kept for a retry. Unpushed and
	 * uncommitted work is saved first, exactly as for a run past its deadline.
	 */
	const relieveDiskPressure = async () => {
		const pressure = report.pressure;
		if (!pressure || pressureFree() >= pressure.target) return;
		// Retries can rebuild generated files; their checkout and receipt stay put.
		await compactDeferredRuns(() => pressureFree() < pressure.target);
		pressureCandidates.sort((a, b) => a.settledAt - b.settledAt);
		for (const { runsDir, name, runDir, settledAt } of pressureCandidates) {
			if (pressureFree() >= pressure.target) break;
			let lock;
			const keep = (reason: HeldReason, detail: string) =>
				pressureKept.set(runDir, { runsDir, name, reason, detail });
			if (!takeItem()) {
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
				if (await pathInUse(runDir)) {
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
					now - settledAt < config.archiveMaxAgeMs,
				);
				if (bytes === undefined) continue;
				if (typeof bytes !== "number") {
					keep("protected", bytes.kept);
					// A failed run waiting for a retry is not compacted anywhere else.
					if (
						runFolderSettled(runDir, true, endedTime) &&
						!(await pathInUse(runDir))
					)
						await compactRun(
							runDir,
							runDirectories(runDir),
							() => pressureFree() < pressure.target,
						);
					continue;
				}
				handledUnderPressure.add(runDir);
				pressure.expiredRuns++;
				pressure.expiredBytes += bytes;
			} catch (error) {
				if (error instanceof FileLockBusyError) {
					report.deferred++;
					keep("deferred", error.message);
					handledUnderPressure.add(runDir);
					continue;
				}
				const message = (error as Error).message?.slice(0, 200);
				report.errors.push(`${name}: ${message}`);
				keep("error", message);
			} finally {
				lock?.release();
			}
		}
		pressure.freeAfter = pressureFree();
		if (pressure.freeAfter >= pressure.target) return;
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
		const partial = await measureHeldFolders(kept, pressureKept, deadline);
		pressure.held.sort((a, b) => b.bytes - a.bytes);
		pressure.heldPartial = partial;
	};
	// Reclaim space before the full age-based sweep when the disk is short.
	progress("checking free disk");
	await relieveDiskPressure();
	for (const dispatcherDir of runners) {
		const plan = planRunner(dispatcherDir, endedTime);
		const archiveDir = join(dispatcherDir, "archive");
		for (const name of runDirectories(plan.runsDir)) {
			const runDir = join(plan.runsDir, name);
			let lock;
			if (handledUnderPressure.has(runDir)) continue;
			if (outOfTime()) continue;
			progress(`run folder ${name}`);
			try {
				if (EXPIRED_SUFFIX.test(name)) {
					if (!takeItem()) continue;
					const originalName = name.replace(EXPIRED_SUFFIX, "");
					const originalRun = join(plan.runsDir, originalName);
					if (
						apply &&
						!(lock = tryRunFolderLock(dispatcherDir, originalName.slice(0, 36)))
					)
						continue;
					await pruneExpiredFolder(name, runDir, originalRun);
					continue;
				}
				const inspection = inspectRunAge(plan, name, runDir, busy, now, config);
				if (!inspection) continue;
				const { compact, expire, dirs, interrupted } = inspection;
				if (compact || expire || interrupted) {
					if (
						apply &&
						!(lock = tryRunFolderLock(dispatcherDir, name.slice(0, 36)))
					)
						continue;
					if (!runFolderSettled(runDir, false, endedTime)) {
						if (
							compact &&
							!visited.has(runDir) &&
							deferredPreparation(runDir) &&
							runFolderDeferred(runDir, (row) => busy(runDir, row)) &&
							!(await pathInUse(runDir))
						) {
							await compactRun(runDir, dirs, () => !outOfTime());
							await reconcilePreparation(runDir, () => true);
						}
						continue;
					}
					if (await pathInUse(runDir)) {
						report.protectedRuns.push(`${name}: a process still uses it`);
						continue;
					}
				}
				const plannedCompaction = compact
					? await compactRun(runDir, dirs)
					: new Set<string>();
				if (interrupted)
					await compactInterruptedRemovals(runDir, dirs, plannedCompaction);
				if (expire) {
					if (takeItem())
						await expireRun(
							plan.runsDir,
							name,
							runDir,
							dirs,
							plannedCompaction,
						);
					continue;
				}
				rotateTurnLogs(runDir, dirs);
			} catch (error) {
				if (error instanceof FileLockBusyError) report.deferred++;
				else reportEntryError(name, error);
			} finally {
				lock?.release();
			}
		}

		for (const name of runDirectories(archiveDir)) {
			let lock;
			try {
				const path = join(archiveDir, name);
				const { runName, receipt, expiresAt } = inspectArchiveAge(
					plan,
					name,
					path,
					config.archiveMaxAgeMs,
				);
				if (now < expiresAt) {
					rotateTurnLogs(path, runDirectories(path));
					continue;
				}
				if (!takeItem()) continue;
				progress(`archive ${name}`);
				if (apply) {
					lock = tryRunFolderLock(dispatcherDir, runName.slice(0, 36));
					if (!lock) continue;
				}
				const runDir = join(plan.runsDir, runName);
				if (
					runRecordOpen(runDir) ||
					busy(path, receipt) ||
					plan.liveNames.has(runName) ||
					readdirSync(path).some((child) => RUN_CHECKOUT.test(child))
				)
					continue;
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
}
