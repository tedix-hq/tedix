import {
	existsSync,
	lstatSync,
	readdirSync,
	realpathSync,
	renameSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import type { RetentionDisk } from "./lane-retention-disk";
import { git, pruneEvictedRefs } from "./lane-retention-git";
import type {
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
	type EndedReceiptTime,
	pathInUse,
	runnerSources,
	RUN_CHECKOUT,
} from "./lane-retention-runs";
import { runFolderSettled, runRecordOpen } from "./lane-run-guard";

interface PruningOptions {
	apply: boolean;
	configDir: string;
	now: number;
	deadline: number;
	disk: RetentionDisk;
	report: RetentionReport;
	endedTime: EndedReceiptTime;
	inUseCheckout: RetentionOptions["inUseCheckout"];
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
}: PruningOptions) {
	const sources = new Set(
		runnerSources(configDir).map((repo) => resolve(repo)),
	);

	async function compactRun(runDir: string, dirs: string[]) {
		const plannedCompaction = new Set<string>();
		const trash = join(runDir, ".compact-trash");
		if (existsSync(trash)) {
			report.compactedBytes += await disk.reclaim(trash, () =>
				rm(trash, { recursive: true, force: true }),
			);
			if (!apply) plannedCompaction.add(trash);
		}
		for (const child of dirs) {
			const checkout = join(runDir, child);
			if (!RUN_CHECKOUT.test(child) || !existsSync(join(checkout, ".git")))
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
				disk.blocks,
				plannedCompaction,
				disk.freeNow,
				deadline,
			);
			report.compactedDirs += result.dirs;
			report.compactedBytes += result.bytes;
		}
		return plannedCompaction;
	}

	/**
	 * Saves a restore point for what each checkout holds uniquely, then
	 * removes the run folder. Returns the bytes freed, or why it was kept.
	 * Under pressure a checkout kept for a retry goes too; the retry restores
	 * the saved work. An abandoned run can expire even if a process sits in it.
	 */
	async function expireRun(
		runsDir: string,
		name: string,
		runDir: string,
		dirs: string[],
		plannedCompaction: Set<string>,
		pressure = false,
		abandoned = false,
	): Promise<number | { kept: string }> {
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
		const before = apply ? disk.freeNow() : 0;
		const estimate = apply ? 0 : await disk.measure(runDir, skip);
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

	async function pruneRestorePoints(
		keepMs: number,
		outOfTime: () => boolean,
		progress: (step: string) => void,
		reportEntryError: (name: string, error: unknown) => void,
	) {
		const pointsDir = restorePointsDir(configDir);
		if (existsSync(pointsDir)) {
			for (const name of readdirSync(pointsDir)) {
				try {
					const path = join(pointsDir, name);
					const stat = lstatSync(path);
					if (now - stat.mtimeMs < keepMs) continue;
					if (outOfTime()) continue;
					progress(`restore point ${name}`);
					report.restorePointsBytes += await disk.reclaim(path, () =>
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
				keepMs,
				apply,
			);
		}
	}

	return { compactRun, expireRun, pruneExpiredFolder, pruneRestorePoints };
}

export type RetentionPruner = ReturnType<typeof createRetentionPruner>;
