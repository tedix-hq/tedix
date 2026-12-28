import { Computer, computer } from "./computer";
import { SUPERVISOR_UPDATE_PID } from "@tedix/api-contract/utils/desktop-shell";
import type { ChildProcess } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { configDir } from "./shell";

/** Status written by the supervisor controls and read by the desktop. */
export const runnerState: {
	child?: ChildProcess;
	/** A start was asked for and its supervisor does not run yet. */
	starting?: boolean;
	startedAt: number;
	restartTimer?: ReturnType<typeof setTimeout>;
	problem?: string;
	lastFailure?: string;
} = { startedAt: 0 };

/**
 * The menu bar item that starts receiving work. It shows whenever this Mac
 * is not receiving any, signed in or not, so recovery messages point to it:
 * Settings shows Retry only in some states.
 */
export const RESUME_WORK = `Resume Work on This ${Computer}`;
export const RESUME_WORK_STEP =
	computer === "Mac"
		? `right-click the Tedix icon in the menu bar and choose ${RESUME_WORK}`
		: `open the Tedix menu and choose ${RESUME_WORK}`;

let changed: () => void = () => {};

/** Sets what is called when the runners start, stop or fail. */
export function onRunnersChange(listener: () => void): void {
	changed = listener;
}

export function notifyRunnersChange(): void {
	changed();
}

/**
 * There while the person has paused the runners, so that opening the app
 * again leaves them stopped. It holds the time of the pause, and sits in the
 * CLI's folder because the supervisor reads it too: it keeps no runner
 * running while it is there, and the machine tools say so. Any start the
 * person asks for removes it.
 */
export const pausedFile = () => join(configDir(), "runners-paused");
/** Where the app kept it before the supervisor read it. */
const legacyPausedFile = () => join(app.getPath("userData"), "runners-paused");

export function runnersPaused(): boolean {
	if (existsSync(legacyPausedFile())) {
		if (!existsSync(pausedFile())) {
			mkdirSync(configDir(), { recursive: true, mode: 0o700 });
			writeFileSync(pausedFile(), new Date().toISOString());
		}
		rmSync(legacyPausedFile(), { force: true });
	}
	return existsSync(pausedFile());
}

/** The process this app started runs now. */
export function runnersRunning(): boolean {
	const { child } = runnerState;
	return Boolean(child && child.exitCode === null && child.signalCode === null);
}

export function runnersStarting(): boolean {
	return runnerState.starting === true;
}

/** Runs `start`, which leads to a supervisor start, or to none. */
export async function whileStarting<T>(start: () => Promise<T>): Promise<T> {
	runnerState.starting = true;
	try {
		return await start();
	} finally {
		// The spawn clears it too; this covers a start that did not happen.
		if (runnerState.starting) {
			runnerState.starting = false;
			notifyRunnersChange();
		}
	}
}

/** Older supervisors need the app to restart them after a CLI upgrade. */
export function supervisorWatchesUpdates(): boolean {
	try {
		return (
			runnersRunning() &&
			runnerState.child?.pid ===
				Number(readFileSync(join(configDir(), SUPERVISOR_UPDATE_PID), "utf8"))
		);
	} catch {
		return false;
	}
}

/** One line for the menu: running, or why not. */
export function runnersProblem(): string | undefined {
	return runnersRunning() ? undefined : runnerState.problem;
}

export function runnersRetrying(): boolean {
	return runnerState.restartTimer !== undefined;
}

export function runnersStartedAt(): number {
	return runnerState.startedAt;
}

export function runnersLastFailure(): string | undefined {
	return runnerState.lastFailure;
}
