import {
	SUPERVISOR_RELOAD_EXIT_CODE,
	SUPERVISOR_UPDATE_PID,
} from "@tedix/api-contract/utils/desktop-shell";
import { isolatedDesktop } from "./channel";
import { type ChildProcess, spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { harnessPath } from "./harness-target";
import { log } from "./log";
import { RUNNER_STARTUP_GRACE_MS } from "./runner-readiness";
import { configDir, findTedix, personEnv, type RunResult, run } from "./shell";

/**
 * This Mac's runners run under `tedix supervise`. On a Mac with the app, the
 * app starts it as its own child process while it is open and stops it when
 * it quits. The CLI's login service (`tedix supervise install`) stays for
 * Macs without the app; the app removes it, because two supervisors cannot
 * run at once.
 */
const SERVICE = "dev.tedix.supervisor";
const servicePlist = () =>
	join(homedir(), "Library", "LaunchAgents", `${SERVICE}.plist`);
const serviceName = () => `gui/${process.getuid?.()}/${SERVICE}`;
const pidFile = () => join(configDir(), "supervisor.pid");
/** Where the supervisor's own output goes; its log is `supervisor.log`. */
const outputFile = () => join(configDir(), "supervisor.app.log");
const STOP_WAIT_MS = 30_000;
/** Quick exits in a row after which the app stops and waits for Retry. */
const MAX_QUICK_EXITS = 5;

let child: ChildProcess | undefined;
let startedAt = 0;
/** The runners should run: false before the first start and while quitting. */
let wanted = false;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
/** Quick exits in a row, for waiting longer before each next start. */
let quickExits = 0;
let stopping: Promise<void> | undefined;
/** Why the runners are not running, in one sentence for the person. */
let problem: string | undefined;
/** Why the supervisor last ended on its own; kept while it starts again. */
let lastFailure: string | undefined;

let changed: () => void = () => {};
/** Sets what is called when the runners start, stop or fail. */
export function onRunnersChange(listener: () => void): void {
	changed = listener;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * There while the person has paused the runners, so that opening the app
 * again leaves them stopped. It holds the time of the pause, and sits in the
 * CLI's folder because the supervisor reads it too: it keeps no runner
 * running while it is there, and the machine tools say so. Any start the
 * person asks for removes it.
 */
const pausedFile = () => join(configDir(), "runners-paused");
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
	return Boolean(child && child.exitCode === null && child.signalCode === null);
}

/** Older supervisors need the app to restart them after a CLI upgrade. */
export function supervisorWatchesUpdates(): boolean {
	try {
		return (
			runnersRunning() &&
			child?.pid ===
				Number(readFileSync(join(configDir(), SUPERVISOR_UPDATE_PID), "utf8"))
		);
	} catch {
		return false;
	}
}

/** One line for the menu: running, or why not. */
export function runnersProblem(): string | undefined {
	return runnersRunning() ? undefined : problem;
}

export function runnersRetrying(): boolean {
	return restartTimer !== undefined;
}

export function runnersStartedAt(): number {
	return startedAt;
}

export function runnersLastFailure(): string | undefined {
	return lastFailure;
}

async function serviceLoaded(): Promise<boolean> {
	return (
		await run("/bin/launchctl", ["print", serviceName()], { timeoutMs: 15_000 })
	).ok;
}

/**
 * Unloads and deletes the CLI's login service. True when there was one, so
 * the caller knows this start took the runners over from it. Runs on every
 * start: `tedix supervise install` in a terminal puts it back.
 */
export async function removeLoginService(): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	if (
		isolatedDesktop ||
		(!app.isPackaged && process.env.TEDIX_DEV_RUNNERS !== "1")
	)
		return false;
	const loaded = await serviceLoaded();
	if (!loaded && !existsSync(servicePlist())) return false;
	log("runners: removing the dev.tedix.supervisor login service");
	if (loaded) {
		await run("/bin/launchctl", ["bootout", serviceName()], {
			timeoutMs: 15_000,
		});
		// launchd gives the service up to 20 seconds to stop.
		for (let waited = 0; waited < 60 && (await serviceLoaded()); waited++)
			await pause(500);
	}
	rmSync(servicePlist(), { force: true });
	log("runners: the login service is removed; the app runs the runners now");
	return true;
}

/** The supervisor that holds the lock now, when it is not this app's child. */
function otherSupervisor(): number | undefined {
	let pid: number;
	try {
		pid = Number(readFileSync(pidFile(), "utf8"));
	} catch {
		return undefined;
	}
	if (!Number.isSafeInteger(pid) || pid <= 1 || pid === child?.pid) return;
	return alive(pid) ? pid : undefined;
}

/**
 * A supervisor left behind by an earlier copy of this app that ended
 * without stopping it (a crash, or a CLI too old to notice): its parent is
 * gone, so it is stopped. One started from a terminal is left alone.
 */
async function stopLeftBehind(): Promise<void> {
	const pid = otherSupervisor();
	if (!pid) return;
	const ps = await run("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], {
		timeoutMs: 15_000,
	});
	if (!ps.ok) return;
	const [ppid, ...command] = ps.output.trim().split(/\s+/);
	if (ppid !== "1" || !command.join(" ").includes("supervise")) return;
	log(`runners: stopping a supervisor left behind (pid ${pid})`);
	await stopPid(pid);
}

async function stopPid(pid: number): Promise<void> {
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return;
	}
	for (let waited = 0; waited < STOP_WAIT_MS && alive(pid); waited += 250)
		await pause(250);
	if (!alive(pid)) return;
	await stopRunnerProcesses();
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		/* Gone. */
	}
}

/**
 * Each runner runs in its own process group and outlives a supervisor that
 * was killed. `tedix supervise runners` names the live ones; this stops them.
 */
async function stopRunnerProcesses(): Promise<void> {
	const tedix = findTedix();
	if (!tedix) return;
	let rows: { pid?: unknown }[] = [];
	try {
		rows =
			(
				JSON.parse(
					(await run(tedix, ["supervise", "runners"], { timeoutMs: 20_000 }))
						.output,
				) as { runners?: { pid?: unknown }[] }
			).runners ?? [];
	} catch {
		return;
	}
	for (const { pid } of rows)
		if (typeof pid === "number" && pid > 1)
			try {
				process.kill(-pid, "SIGTERM");
			} catch {
				/* Gone. */
			}
}

/** The supervisor uses the same desktop executables as setup. */
function supervisorEnv(): NodeJS.ProcessEnv {
	const env = personEnv();
	env.PATH = harnessPath();
	// The supervisor stops when this app is gone, also after a crash.
	env.TEDIX_SUPERVISOR_PARENT = String(process.pid);
	env.TEDIX_DESKTOP_LOGIN_ALERTS = "1";
	return env;
}

function fail(reason: string): RunResult {
	problem = reason;
	log(`runners: ${reason}`);
	changed();
	return { ok: false, output: reason };
}

/**
 * Starts `tedix supervise` as this app's child, and keeps it running until
 * `stopRunners`. Resolves once it has run for two seconds, or with the reason
 * it did not start. It ends a pause, unless `keepPaused`: then the supervisor
 * starts only this Mac's machine tools.
 */
export async function startRunners({
	keepPaused = false,
	retry = false,
}: { keepPaused?: boolean; retry?: boolean } = {}): Promise<RunResult> {
	if (process.platform !== "darwin")
		return fail("Run tedix supervise yourself on this system.");
	if (isolatedDesktop)
		return fail("This edition leaves the Mac’s runners to Tedix.");
	// Like `tedix://` links, the runners belong to the installed app.
	if (!app.isPackaged && process.env.TEDIX_DEV_RUNNERS !== "1")
		return fail(
			"Tedix Dev leaves this Mac's runners to the installed app. Start it with TEDIX_DEV_RUNNERS=1 to run them from here.",
		);
	wanted = true;
	if (!retry) quickExits = 0;
	if (!keepPaused) rmSync(pausedFile(), { force: true });
	clearTimeout(restartTimer);
	restartTimer = undefined;
	if (runnersRunning()) return { ok: true, output: "" };
	await stopping;
	await removeLoginService();
	await stopLeftBehind();
	// Quit was chosen while this start waited.
	if (!wanted) return { ok: false, output: "Tedix is quitting." };
	// Another caller can have started the supervisor during the cleanup.
	if (runnersRunning()) return { ok: true, output: "" };
	const other = otherSupervisor();
	if (other)
		return fail(
			`Another tedix supervise (process ${other}) runs this Mac's runners. Stop it, then choose Restart Runners.`,
		);
	const tedix = findTedix();
	if (!tedix) return fail("The Tedix command-line tool was not found.");
	mkdirSync(configDir(), { recursive: true, mode: 0o700 });
	const output = openSync(outputFile(), "a", 0o600);
	let started: ChildProcess;
	try {
		started = spawn(tedix, ["supervise"], {
			cwd: homedir(),
			env: supervisorEnv(),
			stdio: ["ignore", output, output],
		});
	} finally {
		closeSync(output);
	}
	child = started;
	startedAt = Date.now();
	problem = undefined;
	log(`runners: started tedix supervise (pid ${started.pid})`);
	const exited = new Promise<number | null>((resolve) => {
		started.once("error", (error) => {
			problem = `tedix supervise did not start: ${error.message}`;
			resolve(null);
		});
		started.once("exit", (code) => resolve(code));
	});
	void exited.then((code) => onExit(started, code));
	changed();
	const early = await Promise.race([exited, pause(2000).then(() => "running")]);
	if (early === "running") return { ok: true, output: "" };
	return {
		ok: false,
		output: problem ?? `tedix supervise ended at once (exit ${early}).`,
	};
}

function onExit(ended: ChildProcess, code: number | null): void {
	if (child !== ended) return;
	child = undefined;
	if (!wanted) {
		log(`runners: tedix supervise stopped (exit ${code})`);
		return changed();
	}
	if (code === SUPERVISOR_RELOAD_EXIT_CODE) {
		// It installed a newer CLI; its runners keep running for the new one.
		log("runners: tedix supervise stopped for a newer CLI; starting it again");
		quickExits = 0;
		void startRunners({ keepPaused: runnersPaused() });
		return;
	}
	quickExits =
		Date.now() - startedAt < RUNNER_STARTUP_GRACE_MS ? quickExits + 1 : 0;
	lastFailure =
		problem ??
		`tedix supervise ended (exit ${code}). Its output is in ~/.tedix/supervisor.app.log.`;
	if (quickExits > MAX_QUICK_EXITS) {
		problem = `${lastFailure} It ended ${quickExits} times in a row while starting, so Tedix stopped retrying. Choose Retry after fixing the cause.`;
		log(`runners: ${problem}`);
		return changed();
	}
	const delay = Math.min(5_000 * 2 ** Math.max(0, quickExits - 1), 5 * 60_000);
	problem = `${lastFailure} It starts again in ${Math.round(delay / 1000)} seconds.`;
	log(`runners: ${problem}`);
	restartTimer = setTimeout(() => {
		restartTimer = undefined;
		if (wanted) void startRunners({ keepPaused: runnersPaused(), retry: true });
	}, delay);
	changed();
}

/**
 * Stops the runners this app started and waits for them, at most 30
 * seconds before it stops them by force.
 */
export function stopRunners(): Promise<void> {
	wanted = false;
	lastFailure = undefined;
	clearTimeout(restartTimer);
	restartTimer = undefined;
	const current = child;
	if (!current || !runnersRunning()) return stopping ?? Promise.resolve();
	stopping ??= (async () => {
		log("runners: stopping tedix supervise");
		const pid = current.pid;
		if (pid) await stopPid(pid);
		for (let waited = 0; child === current && waited < 50; waited++)
			await pause(100);
	})().finally(() => {
		stopping = undefined;
	});
	return stopping;
}

/**
 * Stops the runners until the person resumes or restarts them; tasks running
 * on this Mac stop. The supervisor starts again with the pause in place, so
 * the read-only machine tools keep answering.
 */
export async function pauseRunners(): Promise<void> {
	mkdirSync(configDir(), { recursive: true, mode: 0o700 });
	writeFileSync(pausedFile(), new Date().toISOString());
	log("runners: paused by the person");
	await stopRunners();
	const result = await startRunners({ keepPaused: true });
	if (!result.ok) log(`runners: machine tools not started (${result.output})`);
	changed();
}

/** Stops the runners and starts them again: after a new command-line tool or a changed runner. */
export async function restartRunners(): Promise<RunResult> {
	await stopRunners();
	return startRunners();
}
