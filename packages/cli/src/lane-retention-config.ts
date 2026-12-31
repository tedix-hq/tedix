import { readComputerLimits, tedixConfigDir } from "./computer-limits";

export const REGENERABLE_DIRECTORIES: ReadonlySet<string> = new Set([
	"node_modules",
	"dist",
	"build",
	"coverage",
	".next",
	".turbo",
	".vite",
	".cache",
	"target",
]);

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

export interface RetentionConfig {
	/** Settled run worktrees lose regenerable folders after this long quiet. */
	compactAfterMs: number;
	/** A settled run folder is removed after this long. */
	expireAfterMs: number;
	/** A deferred run whose Attempt ended is removed after this long idle. */
	idleMs: number;
	/** Minimum age to prune an evicted ref proven reachable from origin/main. */
	restoreKeepMs: number;
	/** Log files rotate past this size. */
	logMaxBytes: number;
	/** Rotated generations kept per log (`name.log`, `name.log.1` …). */
	logKeepFiles: number;
	/** Archived run folders are deleted after this long. */
	archiveMaxAgeMs: number;
	freeDiskLowBytes: number;
	freeDiskHighBytes: number;
	dependencySpareBudgetBytes: number;
	/** Spare packages are removed only below this much free disk. */
	dropSparesBelowBytes: number;
	maxItemsPerPass: number;
}

export { tedixConfigDir };

/** Ages, log sizes and disk targets for cleanup, from the organization's policy. */
export function readRetentionConfig(): RetentionConfig {
	const { cleanup } = readComputerLimits();
	return {
		compactAfterMs: cleanup.compactAfterHours * HOUR,
		expireAfterMs: cleanup.expireAfterDays * DAY,
		idleMs: cleanup.idleDays * DAY,
		restoreKeepMs: cleanup.restoreKeepDays * DAY,
		logMaxBytes: Math.round(cleanup.logMaxMB * 1024 * 1024),
		logKeepFiles: cleanup.logKeepFiles,
		archiveMaxAgeMs: cleanup.archiveDays * DAY,
		freeDiskLowBytes: Math.round(cleanup.startBelowGB * 1e9),
		freeDiskHighBytes: Math.round(cleanup.stopAboveGB * 1e9),
		dependencySpareBudgetBytes: Math.round(cleanup.spareDependenciesGB * 1e9),
		dropSparesBelowBytes: Math.round(cleanup.dropSparesBelowGB * 1e9),
		maxItemsPerPass: cleanup.maxItemsPerPass,
	};
}
