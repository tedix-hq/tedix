import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

const DAY = 24 * 60 * 60_000;
const GIB = 1024 ** 3;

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
	maxItemsPerPass: number;
}

export const RETENTION_DEFAULTS: RetentionConfig = {
	compactAfterMs: 60 * 60_000,
	expireAfterMs: 14 * DAY,
	idleMs: 14 * DAY,
	restoreKeepMs: 14 * DAY,
	logMaxBytes: 10 * 1024 * 1024,
	logKeepFiles: 10,
	archiveMaxAgeMs: 7 * DAY,
	freeDiskLowBytes: 100_000_000_000,
	freeDiskHighBytes: 125 * GIB,
	dependencySpareBudgetBytes: 20 * GIB,
	maxItemsPerPass: 64,
};

const CONFIG_FILE = "retention.json";

export function tedixConfigDir(env: NodeJS.ProcessEnv): string {
	return env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

/**
 * `~/.tedix/retention.json` overrides any subset of the defaults. Hours and
 * days are the units a person edits; every value must be positive.
 */
export function readRetentionConfig(
	env: NodeJS.ProcessEnv,
	configDir = tedixConfigDir(env),
): RetentionConfig {
	const config = { ...RETENTION_DEFAULTS };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(join(configDir, CONFIG_FILE), "utf8"));
	} catch {
		return config;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		return config;
	const file = raw as Record<string, unknown>;
	const positive = (key: string) => {
		const value = file[key];
		return typeof value === "number" && Number.isFinite(value) && value > 0
			? value
			: undefined;
	};
	const compact = positive("compactAfterHours");
	if (compact !== undefined) config.compactAfterMs = compact * 60 * 60_000;
	const expire = positive("expireAfterDays");
	if (expire !== undefined) config.expireAfterMs = expire * 24 * 60 * 60_000;
	const idle = positive("idleDays");
	if (idle !== undefined) config.idleMs = idle * 24 * 60 * 60_000;
	const restore = positive("restoreKeepDays");
	if (restore !== undefined) config.restoreKeepMs = restore * 24 * 60 * 60_000;
	const archive = positive("archiveDays");
	if (archive !== undefined)
		config.archiveMaxAgeMs = archive * 24 * 60 * 60_000;
	const logMax = positive("logMaxMB");
	if (logMax !== undefined) config.logMaxBytes = logMax * 1024 * 1024;
	const keep = file.logKeepFiles;
	if (typeof keep === "number" && Number.isInteger(keep) && keep >= 1)
		config.logKeepFiles = keep;
	const low =
		(positive("freeDiskLowGiB") ?? config.freeDiskLowBytes / GIB) * GIB;
	const high =
		(positive("freeDiskHighGiB") ?? config.freeDiskHighBytes / GIB) * GIB;
	if (
		Number.isSafeInteger(Math.floor(high)) &&
		low <= high &&
		low >= 50_000_000_000
	) {
		config.freeDiskLowBytes = low;
		config.freeDiskHighBytes = high;
	}
	const spareBudget = file.dependencySpareBudgetGiB;
	if (
		typeof spareBudget === "number" &&
		spareBudget >= 0 &&
		Number.isSafeInteger(Math.floor(spareBudget * GIB))
	)
		config.dependencySpareBudgetBytes = spareBudget * GIB;
	const maxItems = positive("maxItemsPerPass");
	if (maxItems !== undefined && Number.isSafeInteger(maxItems))
		config.maxItemsPerPass = maxItems;
	return config;
}
