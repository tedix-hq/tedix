import { statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { RetentionConfig } from "./lane-retention-config";
import {
	type RetentionDisk,
	RETENTION_FREE_DISK_TARGET,
} from "./lane-retention-disk";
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
	settledTime,
	type RunReceipt,
} from "./lane-retention-runs";
import {
	runFolderSettled,
	runRecordOpen,
	tryRunFolderLock,
} from "./lane-run-guard";
import { UUID_RE } from "./work-identity";

interface SweepOptions {
	runners: string[];
	liveness: Awaited<ReturnType<typeof readRetentionLiveness>>;
	config: RetentionConfig;
	now: number;
	apply: boolean;
	disk: RetentionDisk;
	pruner: RetentionPruner;
	report: RetentionReport;
	outOfTime: () => boolean;
	progress: (step: string) => void;
	measureHeld: (pressure: NonNullable<RetentionReport["pressure"]>) => boolean;
	rotateTurnLogs: (runDir: string, dirs: string[]) => void;
	reportEntryError: (name: string, error: unknown) => void;
}

export async function sweepRunFolders({
	runners,
	liveness: { busy, canIgnoreCwd, endedTime },
	config,
	now,
	apply,
	disk: { freeNow, reclaim },
	pruner: { compactRun, expireRun, pruneExpiredFolder },
	report,
	outOfTime,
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
		const target = RETENTION_FREE_DISK_TARGET;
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
				const plannedCompaction = compact
					? await compactRun(runDir, dirs)
					: new Set<string>();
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
}
