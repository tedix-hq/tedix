import { alive } from "./process-alive";
import { SUPERVISOR_UPDATE_PID } from "@tedix/api-contract/utils/desktop-shell";
import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { selfCommand } from "./shared";
import { underClamp } from "./utility-clamp";
import {
	configDir,
	LAUNCH_AGENT_LABEL,
	pause,
	supervisorLog,
} from "./supervise-runtime";

/** One supervisor per user: a PID file, taken over when its owner is gone. */
export function acquireLock(env: NodeJS.ProcessEnv): (() => void) | undefined {
	const path = join(configDir(env), "supervisor.pid");
	mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
			return () => rmSync(path, { force: true });
		} catch {
			const owner = Number(readFileSync(path, "utf8"));
			if (Number.isInteger(owner) && owner > 0 && alive(owner))
				return undefined;
			rmSync(path, { force: true });
		}
	}
	return undefined;
}

function launchAgentPath(): string {
	return join(
		homedir(),
		"Library",
		"LaunchAgents",
		`${LAUNCH_AGENT_LABEL}.plist`,
	);
}

const xml = (value: string) =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");

/** Set on a supervisor that launchd already restarted to leave the clamp. */
export const SUPERVISOR_HANDOFF_ENV = "TEDIX_SUPERVISOR_HANDOFF";

/**
 * The runners inherit the supervisor's utility clamp and nothing lifts it from
 * a running process, so a clamped supervisor has launchd start it again as an
 * Interactive job: launchd clamps its other jobs, and so does a shell an agent
 * runs in. "handed-off" means another process takes over and this one exits;
 * "reloading" means launchd is about to stop this one and load it again.
 */
export async function leaveUtilityClamp(
	env: NodeJS.ProcessEnv,
	{
		clamped = underClamp,
		run = systemLaunchctl(),
		installed = launchAgentPath(),
		reload = () => startLaunchAgentReload(env, () => {}),
		release = () => {},
	} = {},
): Promise<"stayed" | "handed-off" | "reloading"> {
	const handedOff = env[SUPERVISOR_HANDOFF_ENV] === "1";
	// Only for this process: a supervisor started below it decides for itself.
	delete env[SUPERVISOR_HANDOFF_ENV];
	if (handedOff || !clamped()) return "stayed";
	const log = (line: string) => supervisorLog(env, `utility clamp: ${line}`);
	const domain = `gui/${process.getuid!()}`;
	const own = env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL;
	const other = /^\s*pid = (\d+)$/m.exec(
		run(["print", `${domain}/${LAUNCH_AGENT_LABEL}`]).output,
	)?.[1];
	// Loading the job again would stop a supervisor that is not this one.
	if (!own && other) return "stayed";
	const path = existsSync(installed)
		? installed
		: join(configDir(env), "supervisor", "host-agent.plist");
	const [command, prefix] = selfCommand();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		launchAgentPlist([command, ...prefix, "supervise"], {
			...env,
			[SUPERVISOR_HANDOFF_ENV]: "1",
		}),
		{ mode: 0o644 },
	);
	if (own) {
		if (!reload()) return "stayed";
		log("reloading the LaunchAgent as an Interactive job");
		return "reloading";
	}
	release();
	const error = await loadLaunchAgent(path, domain, run);
	if (error) {
		log(`runners will be slow on a busy Mac: ${error}`);
		return "stayed";
	}
	const from = env.XPC_SERVICE_NAME;
	log(
		`launchd job ${LAUNCH_AGENT_LABEL} takes over from this process${from && from !== "0" ? ` (started by ${from})` : ""}; stop it with launchctl bootout ${domain}/${LAUNCH_AGENT_LABEL}`,
	);
	return "handed-off";
}

export function launchAgentPlist(
	program: string[],
	env: NodeJS.ProcessEnv,
): string {
	const logPath = join(configDir(env), "supervisor.launchd.log");
	const variables: Record<string, string> = {
		PATH: env.PATH || "/usr/bin:/bin",
		...(env.TEDIX_CONFIG_DIR ? { TEDIX_CONFIG_DIR: env.TEDIX_CONFIG_DIR } : {}),
		...(env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {}),
		...(env.TEDIX_RUNNER_COMPUTER_USE === "1"
			? { TEDIX_RUNNER_COMPUTER_USE: "1" }
			: {}),
		...(env.TEDIX_QA_SURFACES
			? { TEDIX_QA_SURFACES: env.TEDIX_QA_SURFACES }
			: {}),
		...(env[SUPERVISOR_HANDOFF_ENV]
			? { [SUPERVISOR_HANDOFF_ENV]: env[SUPERVISOR_HANDOFF_ENV] }
			: {}),
	};
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LAUNCH_AGENT_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${program.map((arg) => `		<string>${xml(arg)}</string>`).join("\n")}
	</array>
	<key>EnvironmentVariables</key>
	<dict>
${Object.entries(variables)
	.map(
		([key, value]) =>
			`		<key>${xml(key)}</key>\n		<string>${xml(value)}</string>`,
	)
	.join("\n")}
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>60</integer>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>StandardOutPath</key>
	<string>${xml(logPath)}</string>
	<key>StandardErrorPath</key>
	<string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

export interface LaunchctlResult {
	status: number;
	output: string;
}
export type Launchctl = (args: string[]) => LaunchctlResult;

export function systemLaunchctl(
	bin = "/bin/launchctl",
	timeoutMs = 30_000,
): Launchctl {
	return (args) => {
		const result = spawnSync(bin, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});
		if (
			(result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
		)
			return { status: 1, output: `launchctl timed out after ${timeoutMs} ms` };
		return {
			status: result.status ?? 1,
			output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
		};
	};
}

/**
 * Loads the LaunchAgent at `path` into `domain`, replacing a loaded copy.
 * `bootout` returns before launchd finishes tearing the old job down, so an
 * immediate `bootstrap` fails on a reinstall; wait for the old job to leave,
 * retry the bootstrap, and let `launchctl print` decide the outcome. launchd
 * gives a job 20 seconds to exit before killing it, so the unload wait is
 * longer than that.
 * Returns an error message, or undefined once the job is loaded.
 */
export async function loadLaunchAgent(
	path: string,
	domain: string,
	run: Launchctl,
	{ attempts = 20, unloadAttempts = 120, sleep = pause, delayMs = 250 } = {},
): Promise<string | undefined> {
	const service = `${domain}/${LAUNCH_AGENT_LABEL}`;
	const loaded = () => run(["print", service]).status === 0;
	// "Not loaded" is the fresh-install case, not an error.
	run(["bootout", service]);
	let waited = 0;
	while (loaded()) {
		if (++waited >= unloadAttempts)
			return `the existing ${service} did not unload; run launchctl bootout ${service} and retry.`;
		await sleep(delayMs);
	}
	let last: LaunchctlResult = { status: 1, output: "" };
	for (let attempt = 0; attempt < attempts; attempt++) {
		last = run(["bootstrap", domain, path]);
		if (last.status === 0 || loaded()) break;
		await sleep(delayMs);
	}
	if (loaded()) return undefined;
	return `launchctl bootstrap ${domain} failed (exit ${last.status}${last.output ? `: ${last.output}` : ""}).`;
}

const realPath = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

export const RELOAD_LAUNCH_AGENT = "--reload-launch-agent";

/** The file the loaded job came from, which a hand-off keeps in the config dir. */
const loadedPlist = (printed: string) =>
	/^\s*path = (.+)$/m.exec(printed)?.[1] ?? launchAgentPath();

function launchAgentRuns(target: string, pid: number, run: Launchctl): boolean {
	const service = `gui/${process.getuid!()}/${LAUNCH_AGENT_LABEL}`;
	const loaded = run(["print", service]);
	const program = /^\s*program = (.+)$/m.exec(loaded.output)?.[1];
	const runningPid = /^\s*pid = (\d+)$/m.exec(loaded.output)?.[1];
	return (
		loaded.status === 0 &&
		program !== undefined &&
		realPath(program) === realPath(target) &&
		Number(runningPid) === pid
	);
}

/** The helper must survive the launchd process group it unloads. */
export function startLaunchAgentReload(
	env: NodeJS.ProcessEnv,
	onFailure: () => void,
): boolean {
	if (
		process.platform !== "darwin" ||
		env.XPC_SERVICE_NAME !== LAUNCH_AGENT_LABEL ||
		!launchAgentRuns(process.execPath, process.pid, systemLaunchctl())
	)
		return false;
	const helper = spawn(
		process.execPath,
		["supervise", RELOAD_LAUNCH_AGENT, String(process.pid)],
		{ detached: true, env, stdio: ["ignore", "inherit", "inherit"] },
	);
	helper.on("error", (error) => {
		supervisorLog(
			env,
			`update: could not start the reload helper: ${error.message}`,
		);
		onFailure();
	});
	helper.on("exit", (code) => {
		if (code !== 0) onFailure();
	});
	helper.unref();
	return true;
}

/** Called in the replacement binary, outside the supervisor's process group. */
export async function runLaunchAgentReload(
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<number> {
	const pid = Number(args[0]);
	const run = systemLaunchctl();
	const path = loadedPlist(
		run(["print", `gui/${process.getuid!()}/${LAUNCH_AGENT_LABEL}`]).output,
	);
	if (
		process.platform !== "darwin" ||
		env.XPC_SERVICE_NAME !== LAUNCH_AGENT_LABEL ||
		args.length !== 1 ||
		!Number.isSafeInteger(pid) ||
		pid <= 1 ||
		!existsSync(path) ||
		!launchAgentRuns(process.execPath, pid, run)
	) {
		supervisorLog(
			env,
			"update: reload helper could not verify the old LaunchAgent",
		);
		return 1;
	}
	const error = await loadLaunchAgent(path, `gui/${process.getuid!()}`, run);
	if (error) {
		supervisorLog(env, `update: could not reload the LaunchAgent: ${error}`);
		return 1;
	}
	supervisorLog(env, "update: reloaded the LaunchAgent");
	return 0;
}

/**
 * After `tedix update` or `tedix rollback` replaced the file at `target`:
 * when the loaded supervisor runs that file, unload it and load it again.
 * A plain restart is not enough: macOS refuses to start the loaded job once
 * its program file was replaced ("Code Signature Invalid"), so the service
 * would stay down after its next exit. Returns one sentence on what
 * happened, or undefined when no loaded supervisor runs this file.
 */
export async function reloadSupervisorAfterUpdate(
	target: string,
	upgrade = false,
	run: Launchctl = systemLaunchctl(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
	if (process.platform !== "darwin") return undefined;
	const domain = `gui/${process.getuid!()}`;
	const service = `${domain}/${LAUNCH_AGENT_LABEL}`;
	const running = () =>
		/^\s*state = running$/m.test(run(["print", service]).output);
	const loaded = run(["print", service]);
	const program = /^\s*program = (.+)$/m.exec(loaded.output)?.[1];
	if (loaded.status !== 0 || !program) return undefined;
	if (realPath(program) !== realPath(target)) return undefined;
	// Only a supervisor watching this replacement can arrange its own reload.
	// Older supervisors, reinstalls and rollbacks still need launchctl here.
	if (upgrade) {
		const pid = /^\s*pid = (\d+)$/m.exec(loaded.output)?.[1];
		try {
			if (
				pid &&
				readFileSync(join(configDir(env), SUPERVISOR_UPDATE_PID), "utf8") ===
					pid
			)
				return "The background service will restart automatically after waiting for active runs.";
		} catch {
			// No matching supervisor announced update support.
		}
	}
	const path = loadedPlist(loaded.output);
	const byHand = `launchctl bootout ${service}; launchctl bootstrap ${domain} ${path}`;
	// Unloading the service stops everything it started, this command included.
	if (env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL)
		return `The background service started this command, so it was not reloaded and keeps running the version before. Reload it from a terminal: ${byHand}`;
	const error = await loadLaunchAgent(path, domain, run);
	if (error)
		return `The background service was not reloaded: ${error} Reload it yourself: ${byHand}`;
	for (let waited = 0; waited < 40 && !running(); waited++) await pause(250);
	return running()
		? "Reloaded the background service; it now runs this version. Runs that were in progress were stopped."
		: `The background service was reloaded but is not running. Check ~/.tedix/supervisor.launchd.log, or reload it yourself: ${byHand}`;
}

export async function install(env: NodeJS.ProcessEnv): Promise<number> {
	if (process.platform !== "darwin") {
		console.error(
			"tedix host-agent install writes a macOS LaunchAgent; elsewhere run tedix host-agent under your own service manager.",
		);
		return 1;
	}
	const [command, prefix] = selfCommand();
	const path = launchAgentPath();
	mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
	writeFileSync(
		path,
		launchAgentPlist([command, ...prefix, "supervise"], env),
		{
			mode: 0o644,
		},
	);
	const error = await loadLaunchAgent(
		path,
		`gui/${process.getuid!()}`,
		systemLaunchctl(),
	);
	if (error) {
		console.error(`Wrote ${path} but ${error}`);
		return 1;
	}
	console.log(
		`Installed ${path}; the host agent runs now and at every login. Remove it with tedix host-agent uninstall.`,
	);
	return 0;
}

export function uninstall(): number {
	if (process.platform !== "darwin") return 0;
	// A reload helper must not bootstrap the job after it is uninstalled.
	rmSync(launchAgentPath(), { force: true });
	systemLaunchctl()([
		"bootout",
		`gui/${process.getuid!()}/${LAUNCH_AGENT_LABEL}`,
	]);
	console.log("Removed the Tedix host agent LaunchAgent.");
	return 0;
}
