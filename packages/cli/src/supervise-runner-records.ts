import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
	derivedRunnerKey,
	runnerKey,
	runnerSchema,
	type RunnerDuty,
} from "./supervise-runner-schema";
import { configDir } from "./supervise-runtime";

/** The runner duty file in the Tedix config directory. */
export const RUNNERS_FILE = "supervisor-runners.json";
/** Child records live beside the supervisor's own state, never in a runner's
 * directory: the runner treats every `.json` there as a Work receipt. */
export const RUNNER_RECORDS_DIR = ["supervisor", "runners"] as const;

const fileSchema = z.object({
	version: z.literal(1),
	runners: z.array(runnerSchema),
});

export function enrolledRunnerKey(
	env: NodeJS.ProcessEnv,
	runner: Pick<RunnerDuty, "workspace" | "organization" | "executor"> &
		Partial<Pick<RunnerDuty, "project" | "repo">>,
) {
	const derived = derivedRunnerKey(runner);
	try {
		const duty = readRunnerDuties(env).find(
			(entry) => derivedRunnerKey(entry) === derived,
		);
		if (duty) return runnerKey(duty);
	} catch {}
	return derived;
}

function runnersPath(env: NodeJS.ProcessEnv): string {
	return join(configDir(env), RUNNERS_FILE);
}

/** Throws when the file exists but does not parse: a typo must not silently stop every runner. */
export function readRunnerDuties(env: NodeJS.ProcessEnv): RunnerDuty[] {
	const path = runnersPath(env);
	if (!existsSync(path)) return [];
	return fileSchema.parse(JSON.parse(readFileSync(path, "utf8"))).runners;
}

function writeRunnerDuties(
	env: NodeJS.ProcessEnv,
	runners: RunnerDuty[],
): void {
	const path = runnersPath(env);
	mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
	writeFileSync(
		`${path}.tmp`,
		`${JSON.stringify(
			{
				version: 1,
				runners,
			},
			null,
			"\t",
		)}\n`,
		{ mode: 0o600 },
	);
	renameSync(`${path}.tmp`, path);
}

const LOCK_STALE_MS = 30_000;

/**
 * Runs `edit` while holding a lock beside the runners file, so two `tedix`
 * commands (or an install and a verb) never overwrite each other's change.
 * A lock older than 30 seconds belongs to a crashed command and is taken over.
 */
export function withRunnersLock<T>(env: NodeJS.ProcessEnv, edit: () => T): T {
	const lock = `${runnersPath(env)}.lock`;
	mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + 10_000;
	for (;;) {
		try {
			mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS)
					rmSync(lock, { recursive: true, force: true });
			} catch {
				/* Released meanwhile. */
			}
			if (Date.now() > deadline)
				throw new Error(`${lock} is held by another tedix command`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
		}
	}
	try {
		return edit();
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

/** Adds or replaces the duty with the same dispatcher key. */
export function writeRunnerDuty(
	env: NodeJS.ProcessEnv,
	runner: RunnerDuty,
): { replaced: boolean; duty: RunnerDuty } {
	return withRunnersLock(env, () => {
		const runners = readRunnerDuties(env);
		const key = runnerKey(runner);
		const derived = derivedRunnerKey(runner);
		const index = runners.findIndex(
			(entry) =>
				runnerKey(entry) === key || derivedRunnerKey(entry) === derived,
		);
		const existing = runners[index];
		// Keep machine settings that are edited in this file across a reinstall.
		const duty: RunnerDuty = existing
			? {
					...runner,
					key: runner.key ?? existing.key,
					machineName: runner.machineName ?? existing.machineName,
					runnerMenuOverride:
						runner.runnerMenuOverride ?? existing.runnerMenuOverride,
					machineWriteMode:
						runner.machineWriteMode ?? existing.machineWriteMode,
					machineFolders: runner.machineFolders ?? existing.machineFolders,
				}
			: runner;
		if (existing) runners[index] = duty;
		else runners.push(duty);
		writeRunnerDuties(env, runners);
		return { replaced: existing !== undefined, duty };
	});
}

/** The enrolled runner a key names: the full key or a unique prefix of it. */
export function findRunnerDuty(
	runners: RunnerDuty[],
	key: string,
): RunnerDuty | undefined {
	const exact = runners.find((entry) => runnerKey(entry) === key);
	if (exact) return exact;
	const matches = key
		? runners.filter((entry) => runnerKey(entry).startsWith(key))
		: [];
	return matches.length === 1 ? matches[0] : undefined;
}

export function removeRunnerDuty(env: NodeJS.ProcessEnv, key: string): boolean {
	return withRunnersLock(env, () => {
		const runners = readRunnerDuties(env);
		const target = findRunnerDuty(runners, key);
		if (!target) return false;
		writeRunnerDuties(
			env,
			runners.filter((entry) => entry !== target),
		);
		return true;
	});
}

/** Turns an enrolled runner on or off; false when no runner has that key. */
export function setRunnerEnabled(
	env: NodeJS.ProcessEnv,
	key: string,
	enabled: boolean,
): boolean {
	return withRunnersLock(env, () => {
		const runners = readRunnerDuties(env);
		const target = findRunnerDuty(runners, key);
		if (!target) return false;
		if (target.enabled !== enabled) {
			target.enabled = enabled;
			writeRunnerDuties(env, runners);
		}
		return true;
	});
}

/** What the supervisor saved about a runner child it started. */
const runnerChildRecordSchema = z.object({
	pid: z.number().int().positive().optional(),
	startedAt: z.number().optional(),
	identity: z.string().optional(),
	stopRequestedAt: z.number().optional(),
});
export type RunnerChildRecord = z.infer<typeof runnerChildRecordSchema>;

export function runnerChildRecordPath(
	env: NodeJS.ProcessEnv,
	runner: RunnerDuty,
): string {
	return join(
		configDir(env),
		...RUNNER_RECORDS_DIR,
		`${runnerKey(runner)}.json`,
	);
}

/** The saved child record, or an empty one when it is missing or invalid. */
export function readRunnerChildRecord(
	env: NodeJS.ProcessEnv,
	runner: RunnerDuty,
): RunnerChildRecord {
	return readChildRecordFile(runnerChildRecordPath(env, runner));
}

export function readChildRecordFile(path: string): RunnerChildRecord {
	try {
		return runnerChildRecordSchema.parse(
			JSON.parse(readFileSync(path, "utf8")),
		);
	} catch {
		return {};
	}
}

export function writeRunnerChildRecord(
	env: NodeJS.ProcessEnv,
	runner: RunnerDuty,
	record: RunnerChildRecord,
): void {
	const path = runnerChildRecordPath(env, runner);
	try {
		mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
		writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	} catch {
		/* The inherited log still identifies the lane if the record is lost. */
	}
}
