import { randomUUID } from "node:crypto";
import {
	chmodSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { configDir } from "./shell";

/** One entry of the CLI's `supervisor-runners.json`, as the switches need it. */
export interface RunnerEntry {
	index: number;
	executor: string;
	organization: string;
	workspace?: string;
	repo?: string;
	rules?: string;
	enabled: boolean;
	machineName?: string;
	machineWriteMode?: string;
}
type Json = string | boolean | undefined;

export function runnersPath(): string {
	return join(configDir(), "supervisor-runners.json");
}

function runnerFileReadProblem(path: string, code: string | undefined): string {
	const prefix = `Could not read ${path}:`;
	switch (code) {
		case "ENOENT":
			return `${prefix} The file does not exist.`;
		case "EACCES":
		case "EPERM":
			return `${prefix} Permission denied.`;
		case "EISDIR":
			return `${prefix} The path is a folder.`;
		default:
			return `${prefix} The file could not be opened${code ? ` (${code})` : ""}.`;
	}
}

export function readRunnerFile(path = runnersPath()): {
	entries: RunnerEntry[];
	problem?: string;
} {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { entries: [] };
		return { entries: [], problem: runnerFileReadProblem(path, code) };
	}

	let runners: unknown;
	try {
		runners = (JSON.parse(text) as { runners?: unknown } | null)?.runners;
	} catch {
		return {
			entries: [],
			problem: `Could not read ${path}: The file is not in the expected format.`,
		};
	}
	if (
		!Array.isArray(runners) ||
		runners.some(
			(runner) =>
				!runner || typeof runner !== "object" || Array.isArray(runner),
		)
	) {
		return {
			entries: [],
			problem: `Could not read ${path}: The file does not contain a valid list of apps.`,
		};
	}
	const entries = runners.map((runner: Record<string, unknown>, index) => ({
		index,
		executor: typeof runner.executor === "string" ? runner.executor : "?",
		organization:
			typeof runner.organization === "string" ? runner.organization : "",
		workspace:
			typeof runner.workspace === "string" ? runner.workspace : undefined,
		repo: typeof runner.repo === "string" ? runner.repo : undefined,
		rules: typeof runner.rules === "string" ? runner.rules : undefined,
		enabled: runner.enabled !== false,
		machineName:
			typeof runner.machineName === "string" ? runner.machineName : undefined,
		machineWriteMode:
			typeof runner.machineWriteMode === "string"
				? runner.machineWriteMode
				: undefined,
	}));
	return { entries };
}

export function readRunners(): RunnerEntry[] {
	return readRunnerFile().entries;
}

/**
 * The entry whose settings the machine-tools process uses, by the CLI's rule:
 * the first enabled codex runner, else the first enabled one.
 */
export function servingRunner(entries: RunnerEntry[]): RunnerEntry | undefined {
	const enabled = entries.filter((entry) => entry.enabled);
	return enabled.find((entry) => entry.executor === "codex") ?? enabled[0];
}

/**
 * Changes one field of one runner (`undefined` removes the field) and writes
 * the file the way the CLI does, with tabs. Unknown fields and key order stay.
 * Returns undefined when the file is not a runner list or has no such runner.
 */
export function editRunners(
	text: string,
	index: number,
	key: string,
	value: Json,
): string | undefined {
	let file: { runners?: unknown };
	try {
		file = JSON.parse(text);
	} catch {
		return undefined;
	}
	const runner = Array.isArray(file?.runners) ? file.runners[index] : undefined;
	if (!runner || typeof runner !== "object" || Array.isArray(runner))
		return undefined;
	if (value === undefined) delete (runner as Record<string, unknown>)[key];
	else (runner as Record<string, unknown>)[key] = value;
	return `${JSON.stringify(file, null, "\t")}\n`;
}

/** Applies one change and replaces the file atomically; throws and leaves it alone otherwise. */
export function setRunnerField(index: number, key: string, value: Json): void {
	const path = runnersPath();
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		throw new Error(
			runnerFileReadProblem(path, (error as NodeJS.ErrnoException).code),
			{ cause: error },
		);
	}
	const edited = editRunners(text, index, key, value);
	if (edited === undefined)
		throw new Error(`Could not change ${path}. Edit it by hand.`);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, edited, { mode: 0o600 });
		chmodSync(temp, 0o600);
		renameSync(temp, path);
	} catch (error) {
		try {
			rmSync(temp, { force: true });
		} catch {
			// Preserve the save error if cleanup also fails.
		}
		throw error;
	}
}
