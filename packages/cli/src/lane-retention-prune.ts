import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	renameSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tryDependencyCacheLock } from "./lane-dependency-retention";
import type { RetentionDisk } from "./lane-retention-disk";
import {
	noEmbeddedGit,
	regenerableDirs,
	scanDirectories,
	selfContainedCheckout,
} from "./lane-retention-generated";
import { matchesDependencySeed } from "./lane-retention-legacy-deps";
import { git, pruneEvictedRefs } from "./lane-retention-git";
import type {
	RetentionOptions,
	RetentionReport,
} from "./lane-retention-report";
import {
	createRestorePoint,
	removeExpiredCheckout,
	stashRunFolder,
	worktreeSource,
} from "./lane-retention-restore";
import { restorePointsDir } from "./lane-restore-store";
import {
	type EndedReceiptTime,
	pathInUse,
	runDirectories,
	runnerSources,
	RUN_CHECKOUT,
} from "./lane-retention-runs";
import { runFolderSettled, runRecordOpen } from "./lane-run-guard";
import { withLaneWorktreeLock } from "./lane-git-locks";
import { INTERRUPTED_REMOVAL } from "./lane-worktree-folder";
import { pruneLaneWorktrees } from "./lane-worktree-registration";

interface PruningOptions {
	apply: boolean;
	configDir: string;
	now: number;
	deadline: number;
	disk: RetentionDisk;
	report: RetentionReport;
	endedTime: EndedReceiptTime;
	inUseCheckout: RetentionOptions["inUseCheckout"];
	takeItem: () => boolean;
}

export function createRetentionPruner({
	apply,
	configDir,
	now,
	deadline,
	disk,
	report,
	endedTime,
	inUseCheckout,
	takeItem,
}: PruningOptions) {
	const sources = new Set(
		runnerSources(configDir).map((repo) => resolve(repo)),
	);
	const previewedRemovals = new Set<string>();

	async function compactInterruptedRemovals(
		runDir: string,
		dirs: string[],
		planned: Set<string>,
		pressure = false,
	) {
		for (const child of dirs) {
			if (!INTERRUPTED_REMOVAL.test(child)) continue;
			const path = join(runDir, child);
			if (planned.has(path) || !existsSync(path)) continue;
			if (previewedRemovals.has(path)) {
				planned.add(path);
				continue;
			}
			if (!runFolderSettled(runDir, pressure, endedTime) || !takeItem()) return;
			report.compactedBytes += await disk.reclaim(path, () =>
				rm(path, { recursive: true, force: true, maxRetries: 3 }),
			);
			report.compactedDirs++;
			if (!apply) previewedRemovals.add(path);
			planned.add(path);
		}
	}

	async function compactRun(
		runDir: string,
		dirs: string[],
		needsSpace?: () => boolean,
	) {
		const plannedCompaction = new Set<string>();
		const trash = join(runDir, ".compact-trash");
		if (!needsSpace && existsSync(trash) && takeItem()) {
			report.compactedBytes += await disk.reclaim(trash, () =>
				rm(trash, { recursive: true, force: true }),
			);
			if (!apply) plannedCompaction.add(trash);
		}
		for (const child of dirs) {
			if (needsSpace && !needsSpace()) break;
			const checkout = join(runDir, child);
			if (
				!RUN_CHECKOUT.test(child) ||
				INTERRUPTED_REMOVAL.test(child) ||
				!existsSync(join(checkout, ".git"))
			)
				continue;
			if (await dirtyCheckout(checkout)) continue;
			let charged = false;
			for await (const path of regenerableDirs(checkout, deadline)) {
				if (!charged) {
					if (!takeItem()) return plannedCompaction;
					charged = true;
				}
				report.compactedBytes += await disk.reclaim(path, () =>
					rm(path, { recursive: true, force: true }),
				);
				report.compactedDirs++;
				if (!apply) plannedCompaction.add(path);
				if (needsSpace && !needsSpace()) return plannedCompaction;
			}
		}
		return plannedCompaction;
	}

	async function dirtyCheckout(path: string) {
		const status = await git(path, [
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=normal",
			"--ignore-submodules=none",
		]);
		return !status.ok || status.stdout.length > 0;
	}

	/**
	 * Saves a restore point for what each checkout holds uniquely, then
	 * removes the run folder. Returns the bytes freed, or why it was kept.
	 * Under pressure a clean checkout kept for a retry can be evicted after
	 * saving its commits. A dirty checkout or running process keeps the run.
	 */
	async function expireRun(
		runsDir: string,
		name: string,
		runDir: string,
		dirs: string[],
		plannedCompaction: Set<string>,
		pressure = false,
		keepDiagnostics = false,
	): Promise<number | { kept: string }> {
		const unconfirmed = { kept: "run is not settled or is retained for retry" };
		const settled = () => {
			if (runFolderSettled(runDir, pressure, endedTime)) return true;
			report.protectedRuns.push(`${name}: ${unconfirmed.kept}`);
			return false;
		};
		if (!settled()) return unconfirmed;
		const skip = new Set(plannedCompaction);
		await compactInterruptedRemovals(runDir, dirs, skip, pressure);
		const checkouts: { path: string; source: string }[] = [];
		const stash: string[] = [];
		for (const child of dirs) {
			if (!RUN_CHECKOUT.test(child)) continue;
			const checkout = join(runDir, child);
			if (INTERRUPTED_REMOVAL.test(child)) {
				if (skip.has(checkout) || !existsSync(checkout)) continue;
				return { kept: `${child}: interrupted removal deferred` };
			}
			if (existsSync(join(checkout, ".git"))) {
				const source = await worktreeSource(checkout);
				if (!source || !(await git(checkout, ["rev-parse", "HEAD"])).ok)
					throw new Error(`Cannot read Git worktree ${child}`);
				if (await dirtyCheckout(checkout)) {
					const kept = `${child}: holds uncommitted files or Git status failed`;
					report.protectedRuns.push(`${name}: ${kept}`);
					return { kept };
				}
				sources.add(source);
				checkouts.push({ path: checkout, source });
			} else if (readdirSync(checkout).length) {
				skip.add(checkout);
				stash.push(checkout);
			}
		}
		const before = apply ? disk.freeNow() : 0;
		let estimate = 0;
		if (!apply) {
			if (keepDiagnostics) {
				for (const { path } of checkouts)
					estimate += await disk.measure(path, skip);
			} else estimate = await disk.measure(runDir, skip);
		}
		if (apply) {
			for (const { path, source } of checkouts) {
				if (
					!settled() ||
					(await pathInUse(runDir)) ||
					(await dirtyCheckout(path))
				)
					return { kept: `${basename(path)}: run changed or is in use` };
				if (await createRestorePoint(path, name, configDir))
					report.restorePoints++;
				let kept = `${basename(path)}: the checkout must be kept`;
				if (
					!(await removeExpiredCheckout(
						path,
						source,
						(reason) => {
							kept = `${basename(path)}: ${reason}`;
							report.protectedRuns.push(`${name}: ${kept}`);
						},
						inUseCheckout ?? (() => pathInUse(runDir)),
						pressure,
						endedTime,
					))
				)
					return { kept };
			}
			if (!settled()) return unconfirmed;
			for (const path of stash) {
				await stashRunFolder(path, name, configDir, now);
				report.restorePoints++;
			}
			if (!settled()) return unconfirmed;
			if (keepDiagnostics) {
				const archive = join(dirname(runsDir), "archive");
				mkdirSync(archive, { recursive: true, mode: 0o700 });
				renameSync(runDir, join(archive, `${name}-${now}`));
			} else {
				const expired = join(runsDir, `${name}.expired-${now}`);
				renameSync(runDir, expired);
				await rm(expired, { recursive: true, force: true });
			}
		}
		const bytes = apply ? disk.freedSince(before) : estimate;
		report.expiredRuns++;
		report.expiredBytes += bytes;
		return bytes;
	}

	async function pruneExpiredFolder(
		name: string,
		runDir: string,
		originalRun: string,
	) {
		if (runRecordOpen(originalRun) || (await pathInUse(runDir))) return;
		if (readdirSync(runDir).some((child) => RUN_CHECKOUT.test(child))) return;
		let protectedReason: string | undefined;
		let removed = false;
		const bytes = await disk.reclaim(runDir, async () => {
			if (runRecordOpen(originalRun)) {
				protectedReason = "run is not settled or is retained for retry";
				return;
			}
			if (await pathInUse(runDir)) {
				protectedReason = "a process still uses it";
				return;
			}
			if (runRecordOpen(originalRun)) {
				protectedReason = "run is not settled or is retained for retry";
				return;
			}
			await rm(runDir, { recursive: true, force: true });
			removed = true;
		});
		if (apply && !removed) {
			if (protectedReason)
				report.protectedRuns.push(`${name}: ${protectedReason}`);
			return;
		}
		report.expiredRuns++;
		report.expiredBytes += bytes;
	}

	async function compactRestorePoints(
		progress: (step: string) => void,
		reportEntryError: (name: string, error: unknown) => void,
	) {
		const pointsDir = restorePointsDir(configDir);
		if (!lstatSync(pointsDir, { throwIfNoEntry: false })?.isDirectory()) return;
		const points = runDirectories(pointsDir)
			.filter(
				(name) =>
					/^(?:[a-f0-9-]{36})(?:-\d+)?-/.test(name) && !name.includes(".tmp-"),
			)
			.map((name) => ({
				name,
				path: join(pointsDir, name),
				mtime:
					lstatSync(join(pointsDir, name), { throwIfNoEntry: false })
						?.mtimeMs ?? now,
			}))
			.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
		for (const { name, path } of points) {
			if (Date.now() >= deadline) return;
			try {
				progress(`checking restore point ${name}`);
				let checkedUse = false;
				const compact = async (generated: string) => {
					if (!checkedUse) {
						if (await pathInUse(path)) return false;
						checkedUse = true;
					}
					if (!takeItem()) return false;
					report.restorePointsBytes += await disk.reclaim(generated, () =>
						rm(generated, { recursive: true, force: true }),
					);
					report.restoreDependenciesCompacted++;
					return true;
				};
				const gitRoots = new Set<string>();
				for (const repo of scanDirectories(path, deadline)) {
					if (lstatSync(join(repo, ".git"), { throwIfNoEntry: false })) {
						gitRoots.add(repo);
						if (!selfContainedCheckout(repo)) continue;
						for await (const generated of regenerableDirs(repo, deadline, true))
							if (!(await compact(generated))) break;
					} else if (
						basename(repo) === "node_modules" &&
						![...gitRoots].some((root) => repo.startsWith(root + sep))
					) {
						const lock = apply ? tryDependencyCacheLock(configDir) : undefined;
						try {
							if (
								(!apply || lock) &&
								(await matchesDependencySeed(
									path,
									repo,
									configDir,
									deadline,
								)) &&
								(await noEmbeddedGit(repo, deadline, true))
							) {
								if (!(await compact(repo))) break;
							} else report.unverifiedBackupDependencies++;
						} finally {
							lock?.release();
						}
					}
				}
			} catch (error) {
				reportEntryError(name, error);
			}
		}
	}

	async function pruneSourceRepositories(
		keepMs: number,
		outOfTime: () => boolean,
		progress: (step: string) => void,
		reportEntryError: (name: string, error: unknown) => void,
	) {
		const repos = new Set<string>();
		for (const source of sources) {
			try {
				repos.add(realpathSync(source));
			} catch {}
		}
		for (const source of repos) {
			if (outOfTime()) continue;
			if (apply) {
				progress(`pruning worktree metadata in ${source}`);
				try {
					await withLaneWorktreeLock(source, "worktree prune", () =>
						pruneLaneWorktrees(source),
					);
				} catch (error) {
					reportEntryError(source, error);
				}
			}
			progress(`evicted refs ${source}`);
			report.evictedRefsPruned += await pruneEvictedRefs(
				source,
				now,
				keepMs,
				apply,
			);
		}
	}

	return {
		compactInterruptedRemovals,
		compactRun,
		expireRun,
		pruneExpiredFolder,
		compactRestorePoints,
		pruneSourceRepositories,
	};
}

export type RetentionPruner = ReturnType<typeof createRetentionPruner>;
