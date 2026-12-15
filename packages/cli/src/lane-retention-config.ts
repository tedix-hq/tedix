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

export interface RetentionConfig {
	/** Settled run worktrees lose regenerable folders after this long quiet. */
	compactAfterMs: number;
	/** A settled run folder is removed after this long. */
	expireAfterMs: number;
	/** A deferred run whose Attempt ended is removed after this long idle. */
	idleMs: number;
	/** Restore points under `~/.tedix/restore-points` are kept this long. */
	restoreKeepMs: number;
	/** Log files rotate past this size. */
	logMaxBytes: number;
	/** Rotated generations kept per log (`name.log`, `name.log.1` …). */
	logKeepFiles: number;
	/** Archived run folders are deleted after this long. */
	archiveMaxAgeMs: number;
}

export const RETENTION_DEFAULTS: RetentionConfig = {
	compactAfterMs: 60 * 60_000,
	expireAfterMs: 3 * 24 * 60 * 60_000,
	idleMs: 7 * 24 * 60 * 60_000,
	restoreKeepMs: 90 * 24 * 60 * 60_000,
	logMaxBytes: 10 * 1024 * 1024,
	logKeepFiles: 10,
	archiveMaxAgeMs: 14 * 24 * 60 * 60_000,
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
	return config;
}
