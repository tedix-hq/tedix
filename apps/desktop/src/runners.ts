import { computer } from "./computer";
import { runsRunners } from "./platform";
import {
	SUPERVISOR_HANDOVER_SIGNAL,
	SUPERVISOR_RELOAD_EXIT_CODE,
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
import {
	notifyRunnersChange,
	pausedFile,
	RESUME_WORK_STEP,
	runnerState,
	runnersPaused,
	runnersRunning,
	whileStarting,
} from "./runner-state";
import { configDir, findTedix, personEnv, type RunResult, run } from "./shell";

/**
 * This Mac's runners run under `tedix supervise`. On a Mac with the app, the
 * app starts it as its own child process while it is open and stops it when
 * the person quits. Over an update it keeps running, and the new version
 * takes its runners over. The CLI's login service (`tedix host-agent install`)
 * stays for Macs without the app; the app removes it, because two supervisors
 * cannot run at once.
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

/** The runners should run: false before the first start and while quitting. */
let wanted = false;
/** Quick exits in a row, for waiting longer before each next start. */
let quickExits = 0;
let stopping: Promise<void> | undefined;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function serviceLoaded(): Promise<boolean> {
	return (
		await run("/bin/launchctl", ["print", serviceName()], { timeoutMs: 15_000 })
	).ok;
}

/**
 * Unloads and deletes the CLI's login service. True when there was one, so
 * the caller knows this start took the runners over from it. Runs on every
 * start: `tedix host-agent install` in a terminal puts it back.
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
	if (!Number.isSafeInteger(pid) || pid <= 1 || pid === runnerState.child?.pid)
		return;
	return alive(pid) ? pid : undefined;
}

/**
 * A supervisor left behind by an earlier copy of this app that ended
 * without stopping it (an update or a crash): its parent is gone, so it is
 * asked to exit and leave its runners, which the next supervisor adopts.
 * One started from a terminal is left alone.
 */
async function stopLeftBehind(): Promise<void> {
	const pid = otherSupervisor();
	if (!pid) return;
	const ps = await run("/bin/ps", ["-o", "ppid=,command=", "-p", String(pid)], {
		timeoutMs: 15_000,
	});
	if (!ps.ok) return;
	const [ppid, ...command] = ps.output.trim().split(/\s+/);
	if (!command.join(" ").includes("supervise")) return;
	if (ppid !== "1" && !leftByApp(pid, ppid)) return;
	log(`runners: taking over from a supervisor left behind (pid ${pid})`);
	await stopPid(pid, SUPERVISOR_HANDOVER_SIGNAL);
}

/**
 * On a Linux desktop the person's own systemd adopts a process whose parent
 * is gone, not process 1, and also runs services the person set up. Only a
 * supervisor that an app started names that app, and it is no longer its parent.
 */
function leftByApp(pid: number, ppid: string | undefined): boolean {
	if (process.platform !== "linux") return false;
	try {
		const startedBy = readFileSync(`/proc/${pid}/environ`, "utf8")
			.split("\0")
			.find((entry) => entry.startsWith("TEDIX_SUPERVISOR_PARENT="))
			?.split("=")[1];
		return Boolean(startedBy) && startedBy !== ppid;
	} catch {
		return false;
	}
}

async function stopPid(
	pid: number,
	signal: "SIGTERM" | typeof SUPERVISOR_HANDOVER_SIGNAL = "SIGTERM",
): Promise<void> {
	try {
		process.kill(pid, signal);
	} catch {
		return;
	}
	for (let waited = 0; waited < STOP_WAIT_MS && alive(pid); waited += 250)
		await pause(250);
	if (!alive(pid)) return;
	if (signal === "SIGTERM") await stopRunnerProcesses();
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
	// The supervisor stops when this app is gone and does not open again.
	env.TEDIX_SUPERVISOR_PARENT = String(process.pid);
	env.TEDIX_DESKTOP_LOGIN_ALERTS = "1";
	return env;
}

function fail(reason: string): RunResult {
	runnerState.starting = false;
	runnerState.problem = reason;
	log(`runners: ${reason}`);
	notifyRunnersChange();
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
	if (!runsRunners) return fail("Run tedix supervise yourself on this system.");
	if (isolatedDesktop)
		return fail(`Manage work on this ${computer} in Tedix (Stable).`);
	// Like `tedix://` links, the runners belong to the installed app.
	if (!app.isPackaged && process.env.TEDIX_DEV_RUNNERS !== "1")
		return fail(
			`The installed Tedix app manages work on this ${computer}. To receive work in Tedix Dev, start it with TEDIX_DEV_RUNNERS=1.`,
		);
	wanted = true;
	if (!retry) quickExits = 0;
	if (!keepPaused) rmSync(pausedFile(), { force: true });
	clearTimeout(runnerState.restartTimer);
	runnerState.restartTimer = undefined;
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
			`Tedix is already receiving work on this ${computer} outside this app (tedix supervise, process ${other}). Stop that process, then ${RESUME_WORK_STEP}.`,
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
	runnerState.child = started;
	runnerState.starting = false;
	runnerState.startedAt = Date.now();
	runnerState.problem = undefined;
	log(`runners: started tedix supervise (pid ${started.pid})`);
	const exited = new Promise<number | null>((resolve) => {
		started.once("error", (error) => {
			runnerState.problem = `Tedix couldn’t start receiving work (tedix supervise): ${error.message}`;
			resolve(null);
		});
		started.once("exit", (code) => resolve(code));
	});
	void exited.then((code) => onExit(started, code));
	notifyRunnersChange();
	const early = await Promise.race([exited, pause(2000).then(() => "running")]);
	if (early === "running") return { ok: true, output: "" };
	return {
		ok: false,
		output:
			runnerState.problem ??
			`Tedix stopped receiving work as soon as it started (tedix supervise, exit ${early}).`,
	};
}

function onExit(ended: ChildProcess, code: number | null): void {
	if (runnerState.child !== ended) return;
	runnerState.child = undefined;
	if (!wanted) {
		log(`runners: tedix supervise stopped (exit ${code})`);
		return notifyRunnersChange();
	}
	if (code === SUPERVISOR_RELOAD_EXIT_CODE) {
		// It installed a newer CLI; its runners keep running for the new one.
		log("runners: tedix supervise stopped for a newer CLI; starting it again");
		quickExits = 0;
		void startRunners({ keepPaused: runnersPaused() });
		return;
	}
	quickExits =
		Date.now() - runnerState.startedAt < RUNNER_STARTUP_GRACE_MS
			? quickExits + 1
			: 0;
	const lastFailure =
		runnerState.problem ??
		`Tedix stopped receiving work (tedix supervise, exit ${code}). Details are in ~/.tedix/supervisor.app.log.`;
	runnerState.lastFailure = lastFailure;
	if (quickExits > MAX_QUICK_EXITS) {
		runnerState.problem = `${lastFailure} This happened ${quickExits} times in a row, so Tedix stopped trying. Fix the cause, then ${RESUME_WORK_STEP}.`;
		log(`runners: ${runnerState.problem}`);
		return notifyRunnersChange();
	}
	const delay = Math.min(5_000 * 2 ** Math.max(0, quickExits - 1), 5 * 60_000);
	runnerState.problem = `${lastFailure} Tedix tries again in ${Math.round(delay / 1000)} seconds.`;
	log(`runners: ${runnerState.problem}`);
	runnerState.restartTimer = setTimeout(() => {
		runnerState.restartTimer = undefined;
		if (wanted) void startRunners({ keepPaused: runnersPaused(), retry: true });
	}, delay);
	notifyRunnersChange();
}

/**
 * Stops the runners this app started and waits for them, at most 30
 * seconds before it stops them by force.
 */
export function stopRunners(): Promise<void> {
	wanted = false;
	runnerState.lastFailure = undefined;
	clearTimeout(runnerState.restartTimer);
	runnerState.restartTimer = undefined;
	const current = runnerState.child;
	if (!current || !runnersRunning()) return stopping ?? Promise.resolve();
	stopping ??= (async () => {
		log("runners: stopping tedix supervise");
		const pid = current.pid;
		if (pid) await stopPid(pid);
		for (let waited = 0; runnerState.child === current && waited < 50; waited++)
			await pause(100);
	})().finally(() => {
		stopping = undefined;
	});
	return stopping;
}

/**
 * Lets the app end without its supervisor, which keeps the runners going
 * until the next start takes over, or stops them when none comes.
 */
export function leaveRunners(): void {
	wanted = false;
	clearTimeout(runnerState.restartTimer);
	runnerState.restartTimer = undefined;
	log("runners: left running for the next start");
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
	notifyRunnersChange();
}

/** Stops the runners and starts them again: after a new command-line tool or a changed runner. */
export function restartRunners(): Promise<RunResult> {
	return whileStarting(async () => {
		await stopRunners();
		return startRunners();
	});
}
