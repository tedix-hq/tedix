import {
	SUPERVISOR_HANDOVER_SIGNAL,
	SUPERVISOR_RELOAD_EXIT_CODE,
	SUPERVISOR_UPDATE_PID,
} from "@tedix/api-contract/utils/desktop-shell";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDENTITY_ENV, IS_STANDALONE_BUILD } from "./shared";
import { hostAgentUsage } from "./host-usage";
import { startRetention } from "./storage";
import { HostAgent, HOST_AGENT_INTERVAL_MS, hostAgentRead } from "./host-agent";
import { inheritedChildren } from "./supervise-inherited";
import { holdAwake } from "./supervise-awake";
import { startCliUpdates } from "./supervise-cli-updates";
import { codexDriver } from "./supervise-drivers";
import {
	configDir,
	LAUNCH_AGENT_LABEL,
	pause,
	supervisorLog,
} from "./supervise-runtime";
import {
	acquireLock,
	install,
	leaveUtilityClamp,
	RELOAD_LAUNCH_AGENT,
	runLaunchAgentReload,
	startLaunchAgentReload,
	SUPERVISOR_HANDOFF_ENV,
	uninstall,
} from "./supervise-launch-agent";
import { readRunnersPause } from "./runners-pause";
import { parseLogsArgs, runLogs } from "./supervise-logs";
import { startFseventsdWatch } from "./supervise-fseventsd";
import { SuperviseDuties } from "./supervise-duties";
import { MachineToolsDuty } from "./supervise-machine-tools";
import { RunnerDuties } from "./supervise-runners";
import {
	changeRunner,
	listRunners,
	type RunnerVerb,
} from "./supervise-runners-command";
import {
	LIVE_HEALTH_INTERVAL_MS,
	SUPERVISOR_BEAT_INTERVAL_MS,
} from "./supervisor-health";
import { newerInstalledVersion } from "./update-versions";

export { startCliUpdates };

/**
 * How long the runners go on without the Tedix app that started them. An
 * update quits the app and opens the new version, which takes over from here.
 */
const APP_RETURN_MS = 5 * 60_000;
/** How soon a stopped runner's replacement is started once it has exited. */
const REPLACEMENT_CHECK_MS = 2_000;

export async function runHostAgentCommand(args: string[]): Promise<number> {
	const [first] = args;
	if (first === "--help" || first === "-h") {
		console.log(hostAgentUsage);
		return 0;
	}
	const env = { ...process.env };
	if (first === RELOAD_LAUNCH_AGENT)
		return runLaunchAgentReload(args.slice(1), env);
	if (first === "install" && args.length === 1) return install(env);
	if (first === "uninstall" && args.length === 1) return uninstall();
	if (first === "logs") {
		const options = parseLogsArgs(args.slice(1));
		if (typeof options === "string") {
			console.error(`${options} Run tedix host-agent --help.`);
			return 1;
		}
		const controller = new AbortController();
		process.once("SIGINT", () => controller.abort());
		return runLogs(configDir(env), options, {
			write: (text) => process.stdout.write(text),
			error: (text) => console.error(text),
			signal: controller.signal,
		});
	}
	if (first === "runners") {
		const rest = args.slice(1);
		const json = rest.includes("--json");
		const operands = rest.filter((arg) => arg !== "--json");
		if (!operands.length) return listRunners(env, { json });
		const [verb, key, ...extra] = operands;
		const requireRunning =
			verb === "restart" &&
			extra.length === 1 &&
			extra[0] === "--require-running";
		if (
			["disable", "enable", "remove", "restart"].includes(verb!) &&
			key &&
			(!extra.length || requireRunning)
		)
			return changeRunner(env, verb as RunnerVerb, key, { requireRunning });
		console.error(
			"Usage: tedix host-agent runners [--json] | disable|enable|remove <key> | restart <key> [--require-running]",
		);
		return 1;
	}
	const once = first === "--once" && args.length === 1;
	if (args.length && !once) {
		console.error(
			`Unknown host-agent arguments "${args.join(" ")}". Run tedix host-agent --help.`,
		);
		return 1;
	}
	const reapInherited = once ? undefined : inheritedChildren();
	// Questions belong to the signed-in user, never an exported agent identity.
	for (const key of AGENT_IDENTITY_ENV) {
		delete env[key];
		delete process.env[key];
	}
	let release = acquireLock(env);
	// The Tedix app starts its supervisor at normal priority and watches it.
	if (release && !once && IS_STANDALONE_BUILD && !env.TEDIX_SUPERVISOR_PARENT) {
		const held = release;
		let released = false;
		const moved = await leaveUtilityClamp(env, {
			release: () => {
				released = true;
				held();
			},
		});
		delete process.env[SUPERVISOR_HANDOFF_ENV];
		if (moved === "handed-off") return 0;
		// launchd ends this process; a reload that fails leaves it serving.
		if (moved === "reloading") await pause(60_000);
		if (released) release = acquireLock(env);
	}
	if (!release) {
		console.error("Another tedix host-agent is already running.");
		return once ? 0 : 1;
	}
	const runners = once ? undefined : new RunnerDuties({ env });
	const machineTools = once ? undefined : new MachineToolsDuty({ env });
	const hostAgent = new HostAgent({
		env,
		read: hostAgentRead,
		codex: codexDriver(env),
	});
	try {
		if (once) {
			const delivered = await hostAgent.tick(true);
			const { checked, failed } = hostAgent.lastPass;
			console.log(
				`Checked ${checked} waiting question${checked === 1 ? "" : "s"} (${failed} failed); ${delivered} draft${delivered === 1 ? "" : "s"} delivered. Log: ${join(configDir(env), "supervisor.log")}`,
			);
			return hostAgent.leadFailed ? 1 : 0;
		}
		supervisorLog(env, `supervisor started (pid ${process.pid})`);
		const releaseAwake = holdAwake((message) => supervisorLog(env, message));
		let stopped = false;
		let exitCode = 0;
		// Started by the Tedix app: stop when the app is gone and stays gone.
		const parent = Number(env.TEDIX_SUPERVISOR_PARENT);
		delete env.TEDIX_SUPERVISOR_PARENT;
		const appStarted = Number.isSafeInteger(parent) && parent > 1;
		let appGoneAt: number | undefined;
		const appGone = () => {
			if (!appStarted || process.ppid === parent) return false;
			if (appGoneAt === undefined) {
				appGoneAt = performance.now();
				supervisorLog(
					env,
					"the Tedix app that started this supervisor is gone; keeping its runners for up to five minutes until Tedix opens again",
				);
			}
			return true;
		};
		const managed =
			IS_STANDALONE_BUILD &&
			(appStarted || env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL);
		const installedVersion = newerInstalledVersion();
		const updatePid = join(configDir(env), SUPERVISOR_UPDATE_PID);
		if (managed) writeFileSync(updatePid, String(process.pid), { mode: 0o600 });
		const paused = () => Boolean(readRunnersPause(configDir(env)));
		const duties = new SuperviseDuties({
			runners,
			machineTools,
			readInstalled: async () =>
				managed ? await installedVersion() : undefined,
			canRestart: () => managed,
			restart: () => {
				if (!appStarted)
					return startLaunchAgentReload(env, () => duties.restartFailed());
				supervisorLog(
					env,
					"update: restarting the supervisor in place on the new CLI",
				);
				exitCode = SUPERVISOR_RELOAD_EXIT_CODE;
				stop(true);
				return true;
			},
			appGone,
			paused,
			log: (line) => supervisorLog(env, line),
		});
		// Runners are checked on their own clock: a slow question or lead pass
		// must not delay restarting a hung runner.
		void duties.check();
		const runnerTimer = setInterval(
			() => void duties.check(),
			HOST_AGENT_INTERVAL_MS,
		);
		const replacementTimer = setInterval(() => {
			reapInherited?.();
			void duties.replace();
		}, REPLACEMENT_CHECK_MS);
		const healthTimer = setInterval(
			() => hostAgent.refreshHealth(true),
			LIVE_HEALTH_INTERVAL_MS,
		);
		const stopRetention = startRetention(env, HOST_AGENT_INTERVAL_MS);
		const stopUpdates = startCliUpdates(env, () => duties.requestRestart());
		const stopFseventsdWatch = startFseventsdWatch(env);
		const beatTimer = setInterval(
			() => void hostAgent.beat(),
			SUPERVISOR_BEAT_INTERVAL_MS,
		);
		void hostAgent.beat();
		// The runners stop at once, not after a slow question pass ends: the
		// Tedix app waits for this process when it quits.
		let halt = () => {};
		const halted = new Promise<void>((resolve) => {
			halt = resolve;
		});
		const stop = (leave = false) => {
			if (stopped) return;
			stopped = true;
			clearInterval(runnerTimer);
			clearInterval(replacementTimer);
			clearInterval(healthTimer);
			stopRetention();
			stopUpdates();
			stopFseventsdWatch();
			if (managed) rmSync(updatePid, { force: true });
			// Detached processes survive bootout and the replacement adopts them.
			duties.stop({ leave });
			halt();
		};
		process.once("SIGTERM", () => stop());
		process.once("SIGINT", () => stop());
		process.once(SUPERVISOR_HANDOVER_SIGNAL, () => {
			if (stopped) return;
			supervisorLog(env, "leaving the runners to the next supervisor");
			stop(true);
		});
		while (!stopped) {
			// A question pass can take minutes; a stop does not wait for it.
			if (!paused()) await Promise.race([hostAgent.tick(), halted]);
			for (
				let waited = 0;
				waited < HOST_AGENT_INTERVAL_MS && !stopped;
				waited += 1000
			) {
				if (appGone() && performance.now() - appGoneAt! >= APP_RETURN_MS) {
					supervisorLog(env, "Tedix did not open again; stopping");
					stop();
					break;
				}
				await pause(1000);
			}
		}
		clearInterval(beatTimer);
		const awakeReleased = releaseAwake();
		if (exitCode === SUPERVISOR_RELOAD_EXIT_CODE)
			await Promise.race([awakeReleased, pause(2000)]);
		supervisorLog(env, "supervisor stopped");
		// A pass still in progress would keep this process alive until it
		// ends, and whoever asked it to stop is waiting.
		release();
		if (exitCode === SUPERVISOR_RELOAD_EXIT_CODE) {
			// Desktop may be suspended. Keep its child PID and parent relationship
			// while loading the replacement at the original executable path.
			try {
				process.execve?.(process.execPath, [process.execPath, "supervise"], {
					...env,
					TEDIX_SUPERVISOR_PARENT: String(parent),
				});
			} catch (error) {
				supervisorLog(env, `update: could not restart in place: ${error}`);
			}
			// If exec is unavailable or fails, Desktop handles the reload exit.
		}
		process.exit(exitCode);
	} finally {
		release();
	}
}
