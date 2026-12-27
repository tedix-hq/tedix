import { existsSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beginFileLock } from "./local-file-lock";
import { pruneDependencyCache } from "./lane-dependency-retention";
import {
	readRetentionConfig,
	RETENTION_DEFAULTS,
	tedixConfigDir,
} from "./lane-retention-config";
import {
	retentionDisk,
	statfsFreeBytes,
	MIN_FREE_DISK_BYTES,
} from "./lane-retention-disk";
import { readRetentionLiveness } from "./lane-retention-liveness";
import {
	LANE_LOG,
	type Rotation,
	rotateLogs,
	SERVICE_LOG,
} from "./lane-retention-logs";
import { createRetentionPruner } from "./lane-retention-prune";
import type {
	RetentionOptions,
	RetentionReport,
} from "./lane-retention-report";
import { runDirectories, RUN_CHECKOUT } from "./lane-retention-runs";
import { pruneSessionTemp } from "./lane-retention-session-temp";
import { sweepRunFolders } from "./lane-retention-sweep";
import { pruneRestorePoints } from "./lane-restore-retention";

/**
 * One retention pass over `~/.tedix`: compact regenerable folders, expire
 * settled runs (oldest first under disk pressure), rotate logs, and prune
 * archives and restore points. Age and log limits live in `retention.json`.
 */
export async function runRetention({
	readers,
	env = process.env,
	configDir = tedixConfigDir(env),
	now = Date.now(),
	apply = true,
	mode,
	continuePressure = false,
	inUseCheckout,
	freeDiskBytes = statfsFreeBytes,
	deadline = Number.POSITIVE_INFINITY,
	progress = () => {},
	measureHeld = () => true,
}: RetentionOptions = {}): Promise<RetentionReport> {
	const config = readRetentionConfig(env, configDir);
	const disk = retentionDisk(configDir, apply, freeDiskBytes, deadline);
	const freeBefore = disk.freeNow();
	const pressureMarker = join(configDir, "storage-pressure");
	const report: RetentionReport = {
		compactedDirs: 0,
		compactedBytes: 0,
		expiredRuns: 0,
		expiredBytes: 0,
		sessionTempFolders: 0,
		sessionTempBytes: 0,
		restorePoints: 0,
		restorePointsPruned: 0,
		rotatedFiles: 0,
		rotatedBytes: 0,
		archivesDeleted: 0,
		archivesBytes: 0,
		restoreDependenciesCompacted: 0,
		unverifiedBackupDependencies: 0,
		restorePointsBytes: 0,
		dependencyCachePruned: 0,
		dependencyCacheBytes: 0,
		evictedRefsPruned: 0,
		freeBefore,
		freeAfter: freeBefore,
		deferred: 0,
		protectedRuns: [],
		errors: [],
	};
	const lock = apply
		? beginFileLock(join(configDir, "storage-gc-lock"))
		: undefined;
	try {
		if (lock && !lock.ready()) {
			report.skipped = "another cleanup is running";
			return report;
		}
		if (apply && mode === "preflight") {
			const marker = join(configDir, "storage-preflight");
			const stamp = lstatSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
			if (now - stamp < 10 * 60_000) {
				report.skipped = "preflight cooldown";
				return report;
			}
			writeFileSync(marker, "", { mode: 0o600 });
		}
		await collect();
		if (apply && disk.freeNow() >= config.freeDiskHighBytes)
			rmSync(pressureMarker, { force: true });
		return report;
	} finally {
		lock?.release();
		report.freeAfter = disk.freeNow();
		if (report.pressure)
			report.pressure.freeAfter = apply ? report.freeAfter : pressureFree();
	}

	function pressureFree() {
		return apply
			? disk.freeNow()
			: freeBefore +
					report.dependencyCacheBytes +
					report.restorePointsBytes +
					report.compactedBytes +
					report.expiredBytes +
					report.sessionTempBytes +
					report.archivesBytes +
					report.rotatedBytes;
	}

	async function collect() {
		if (
			freeBefore <
			(continuePressure || existsSync(pressureMarker)
				? config.freeDiskHighBytes
				: config.freeDiskLowBytes)
		) {
			if (apply && !existsSync(pressureMarker))
				writeFileSync(pressureMarker, "", { mode: 0o600, flag: "wx" });
			report.pressure = {
				freeBefore,
				freeAfter: freeBefore,
				target: config.freeDiskHighBytes,
				expiredRuns: 0,
				expiredBytes: 0,
			};
		}
		const reportEntryError = (name: string, error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			report.errors.push(`${name}: ${message.slice(0, 200)}`);
		};
		const outOfTime = () => {
			if (Date.now() < deadline) return false;
			report.deferred++;
			return true;
		};
		let remaining = mode === "preflight" ? 1 : config.maxItemsPerPass;
		const takeItem = () => {
			if (outOfTime()) return false;
			if (remaining > 0) {
				remaining--;
				return true;
			}
			report.deferred++;
			return false;
		};
		const cachePass = async (
			phase: Parameters<typeof pruneDependencyCache>[0]["phase"],
		) => {
			try {
				progress("pruning dependency caches");
				await pruneDependencyCache({
					configDir,
					config,
					apply,
					now,
					deadline,
					disk,
					report,
					takeItem,
					phase,
					// A higher cleanup target must not empty this cache for good:
					// every run would then install its dependencies again. Spares
					// go below the default watermark, where new runs are held.
					// Seeds share their blocks, so only a nearly full disk takes them.
					needsSpace: (seed) =>
						!!report.pressure &&
						pressureFree() <
							Math.min(
								report.pressure.target,
								seed
									? MIN_FREE_DISK_BYTES
									: RETENTION_DEFAULTS.freeDiskLowBytes,
							),
				});
			} catch (error) {
				reportEntryError("dependency cache", error);
			}
		};
		await cachePass(mode === "preflight" ? "preflight" : "caches");
		if (outOfTime() || mode === "preflight") return;

		try {
			progress("pruning restore points");
			const pruned = await pruneRestorePoints({
				configDir,
				env: { ...env, TEDIX_CONFIG_DIR: configDir },
				apply,
				deadline,
				readWork: readers?.restoreWork,
			});
			report.restorePointsPruned = pruned.count;
			report.restorePointsBytes += pruned.bytes;
			if (pruned.deferred) report.deferred++;
		} catch (error) {
			reportEntryError("restore points", error);
		}
		if (outOfTime()) return;
		const dispatchersDir = join(configDir, "dispatchers");
		const runners =
			mode === "cache-only"
				? []
				: runDirectories(dispatchersDir).map((name) =>
						join(dispatchersDir, name),
					);
		const liveness = await readRetentionLiveness(
			runners,
			{ ...env, TEDIX_CONFIG_DIR: configDir },
			readers,
		);
		if (outOfTime()) return;

		const pruner = createRetentionPruner({
			apply,
			configDir,
			now,
			deadline,
			disk,
			report,
			endedTime: liveness.endedTime,
			inUseCheckout,
			takeItem,
		});
		await pruner.compactRestorePoints(progress, reportEntryError);
		if (outOfTime()) return;
		if (report.pressure && pressureFree() < report.pressure.target)
			await cachePass("pressure-seeds");
		if (outOfTime() || mode === "cache-only") return;
		await pruneSessionTemp({
			configDir,
			env,
			now,
			quietMs: config.compactAfterMs,
			deadline,
			disk,
			report,
			outOfTime,
			progress,
			reportEntryError,
		});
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
		await sweepRunFolders({
			runners,
			liveness,
			config,
			now,
			deadline,
			apply,
			disk,
			pruner,
			report,
			outOfTime,
			takeItem,
			pressureFree,
			progress,
			measureHeld,
			rotateTurnLogs,
			reportEntryError,
		});

		if (!outOfTime()) {
			progress("rotating logs");
			countRotations(rotateLogs(configDir, SERVICE_LOG, config, apply));
		}
		await pruner.pruneSourceRepositories(
			config.restoreKeepMs,
			outOfTime,
			progress,
			reportEntryError,
		);
	}
}
