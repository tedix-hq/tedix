import { lstatSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { tryDependencyCacheLock } from "./lane-dependency-retention";
import {
	noEmbeddedGit,
	regenerableDirs,
	scanDirectories,
	selfContainedCheckout,
} from "./lane-retention-generated";
import { matchesDependencySeed } from "./lane-retention-legacy-deps";
import { pruneEvictedRefs } from "./lane-retention-git";
import {
	createRunEntryPruner,
	type PruningOptions,
} from "./lane-retention-prune-entries";
import { restorePointsDir } from "./lane-restore-store";
import {
	pathInUse,
	runDirectories,
	runnerSources,
} from "./lane-retention-runs";
import { withLaneWorktreeLock } from "./lane-git-locks";
import { pruneLaneWorktrees } from "./lane-worktree-registration";

export function createRetentionPruner(options: PruningOptions) {
	const { apply, configDir, now, deadline, disk, report, takeItem } = options;
	const sources = new Set(
		runnerSources(configDir).map((repo) => resolve(repo)),
	);
	const runEntries = createRunEntryPruner(options, sources);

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

	return { ...runEntries, compactRestorePoints, pruneSourceRepositories };
}

export type RetentionPruner = ReturnType<typeof createRetentionPruner>;
