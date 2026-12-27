import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	renameSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { RetentionDisk } from "./lane-retention-disk";
import { regenerableDirs } from "./lane-retention-generated";
import { git } from "./lane-retention-git";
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
import {
	type EndedReceiptTime,
	pathInUse,
	RUN_CHECKOUT,
} from "./lane-retention-runs";
import { runFolderSettled, runRecordOpen } from "./lane-run-guard";
import { INTERRUPTED_REMOVAL } from "./lane-worktree-folder";

export interface PruningOptions {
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

export function createRunEntryPruner(
	{
		apply,
		configDir,
		now,
		deadline,
		disk,
		report,
		endedTime,
		inUseCheckout,
		takeItem,
	}: PruningOptions,
	sources: Set<string>,
) {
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
			// Uncommitted files stay; only what a lockfile reinstalls goes.
			const dependenciesOnly = await dirtyCheckout(checkout);
			let charged = false;
			for await (const path of regenerableDirs(
				checkout,
				deadline,
				dependenciesOnly,
			)) {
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
	 * removes the run folder. Returns the bytes freed, why it was kept, or
	 * undefined if another process already removed the folder.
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
	): Promise<number | { kept: string } | undefined> {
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
				if (await createRestorePoint(path, name, configDir, "skip-if-busy"))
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
			const archive = join(dirname(runsDir), "archive");
			const target = keepDiagnostics
				? join(archive, `${name}-${now}`)
				: join(runsDir, `${name}.expired-${now}`);
			if (keepDiagnostics) mkdirSync(archive, { recursive: true, mode: 0o700 });
			try {
				renameSync(runDir, target);
			} catch (error) {
				if (
					(error as NodeJS.ErrnoException).code === "ENOENT" &&
					!lstatSync(runDir, { throwIfNoEntry: false })
				)
					return;
				throw error;
			}
			if (!keepDiagnostics) await rm(target, { recursive: true, force: true });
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

	return {
		compactInterruptedRemovals,
		compactRun,
		expireRun,
		pruneExpiredFolder,
	};
}
