import { join } from "node:path";
import { pruneDependencySeeds } from "./lane-dependency-seed";
import { readRetentionConfig, tedixConfigDir } from "./lane-retention-config";
import { retentionDisk, statfsFreeBytes } from "./lane-retention-disk";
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
import { sweepRunFolders } from "./lane-retention-sweep";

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
	const outOfTime = () => {
		if (Date.now() < deadline) return false;
		report.deferred++;
		return true;
	};
	const dispatchersDir = join(configDir, "dispatchers");
	const runners = runDirectories(dispatchersDir).map((name) =>
		join(dispatchersDir, name),
	);
	const liveness = await readRetentionLiveness(
		runners,
		{ ...env, TEDIX_CONFIG_DIR: configDir },
		readers,
	);

	const disk = retentionDisk(configDir, apply, freeDiskBytes, deadline);
	const pruner = createRetentionPruner({
		apply,
		configDir,
		now,
		deadline,
		disk,
		report,
		endedTime: liveness.endedTime,
		inUseCheckout,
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
		apply,
		disk,
		pruner,
		report,
		outOfTime,
		progress,
		measureHeld,
		rotateTurnLogs,
		reportEntryError,
	});

	progress("rotating logs");
	countRotations(rotateLogs(configDir, SERVICE_LOG, config, apply));
	pruneDependencySeeds(configDir, now, config.expireAfterMs, apply);
	await pruner.pruneRestorePoints(
		config.restoreKeepMs,
		outOfTime,
		progress,
		reportEntryError,
	);
	return report;
}
