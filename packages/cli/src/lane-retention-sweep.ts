import { readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { RetentionConfig } from "./lane-retention-config";
import type { RetentionDisk } from "./lane-retention-disk";
import { measureHeldFolders } from "./lane-retention-held";
import type { readRetentionLiveness } from "./lane-retention-liveness";
import type { RetentionPruner } from "./lane-retention-prune";
import type {
	HeldReason,
	HeldRunFolder,
	RetentionReport,
} from "./lane-retention-report";
import {
	alive,
	EXPIRED_SUFFIX,
	newestActivity,
	pathInUse,
	planRunner,
	pressureSettledTime,
	runDirectories,
	RUN_CHECKOUT,
	settledTime,
	type RunReceipt,
} from "./lane-retention-runs";
import {
	deferredPreparation,
	runFolderDeferred,
	runFolderSettled,
	runRecordOpen,
	tryRunFolderLock,
} from "./lane-run-guard";
import { UUID_RE } from "./work-identity";
import { INTERRUPTED_REMOVAL } from "./lane-worktree-folder";
import { git } from "./lane-retention-git";
import { withLaneWorktreeLock } from "./lane-git-locks";
import { laneCheckoutInterrupted } from "./lane-git";
import {
	canonicalPath,
	LANE_WORKTREE_LOCK_REASON,
	lockLaneWorktreeArgs,
} from "./lane-worktree-registration";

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
	const pressureCandidates: {
		runsDir: string;
		name: string;
		runDir: string;
		settledAt: number;
	}[] = [];
	const deferredRuns: {
		runDir: string;
		dispatcherDir: string;
		name: string;
	}[] = [];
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
				});
			else {
				if (receipt?.phase === "deferred")
					deferredRuns.push({ runDir, dispatcherDir, name });
				keep(
					"unsettled",
					receipt
						? `phase ${receipt.phase ?? "unknown"}${receipt.outcome ? `, outcome ${receipt.outcome}` : ""}`
						: "no receipt",
				);
			}
		}
	}
	/** Run folders the pressure pass already expired (planned, in a dry run). */
	const relieved = new Set<string>();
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
			if (relieved.has(runDir)) continue;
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
				const dirs = runDirectories(runDir);
				const interrupted = dirs.some((child) =>
					INTERRUPTED_REMOVAL.test(child),
				);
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
					(settledAt ?? (stamp > 0 ? stamp : statSync(path).mtimeMs)) +
					config.archiveMaxAgeMs;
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
