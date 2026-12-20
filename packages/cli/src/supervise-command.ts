import {
	SUPERVISOR_RELOAD_EXIT_CODE,
	SUPERVISOR_UPDATE_PID,
} from "@tedix/api-contract/utils/desktop-shell";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDENTITY_ENV, IS_STANDALONE_BUILD } from "./shared";
import { startRetention } from "./storage";
import { HostAgent, HOST_AGENT_INTERVAL_MS, hostAgentRead } from "./host-agent";
import { holdAwake } from "./supervise-awake";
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
	RELOAD_LAUNCH_AGENT,
	runLaunchAgentReload,
	startLaunchAgentReload,
	uninstall,
} from "./supervise-launch-agent";
import { readRunnersPause } from "./runners-pause";
import { parseLogsArgs, runLogs } from "./supervise-logs";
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
import { installNewerRelease } from "./update-install";
import { newerInstalledVersion } from "./update-versions";

/** How often the supervisor looks for a new stable CLI release. */
const CLI_UPDATE_INTERVAL_MS = 60 * 60_000;
const CLI_UPDATE_RETRY_MS = 5 * 60_000;

export const hostAgentUsage = `Run the host agent on macOS or Linux to keep runners active and deliver replies.
The previous command, tedix supervise, still works.

  tedix host-agent             Check every 30 seconds until stopped
  tedix host-agent --once      Run one check and exit
  tedix host-agent install     Run it at login as a user LaunchAgent (macOS)
  tedix host-agent uninstall   Stop it and remove the LaunchAgent

On a Mac with the Tedix app, the app runs tedix host-agent itself while it is
open and removes the LaunchAgent; install is for Macs without the app.
  tedix host-agent runners [--json]
                              List the runners it keeps running (table in a terminal)
  tedix host-agent runners disable|enable|remove <key>
                               Change one runner; the host agent applies it at its next check
  tedix host-agent runners restart <key> [--require-running]
                               Ask one runner to restart; with the flag, fail if it cannot be verified as running
  tedix host-agent activity [--json]
                              Show today's live deployments and recent routing decisions

A Codex session's await-input hook waits 90 seconds for a tedi auto reply. When
one arrives later for a Codex chat still waiting on its question, the
host agent queues it with codex queue (an open window acts on it) or, with no
window open, resumes the session headless with codex exec resume. It sends only
tedi drafts the server marked for automatic delivery, once per question and at
most three in a row, the same rules as the hooks. Claude Code sessions keep
their own await-input wake; a draft that arrives after it stopped waiting is
only logged.

It also delivers your own Tedix OS answers that no hook delivered: a closed
Claude Code session is resumed headless with claude -p --resume in its
directory (a session open in a terminal never is; its hooks deliver there), a
Codex session gets codex queue or codex exec resume. Devin uses devin -p -r
and OpenCode uses opencode run --session, preserving the native session ID.
Working sessions are left to their hooks. Missing or unavailable
sessions leave the answer undelivered for its originating chat. The host agent
never creates a Work Item or chooses another chat; delegation remains explicit.
Enable the optional Lead duty in ~/.tedix/supervisor-lead.json with document
references and existing executor sessions in fallback order, including the T3 runner. It defaults to
20 minutes; --once waits for a due pass. See the CLI guide for configuration.
The host agent also runs every runner listed in
~/.tedix/supervisor-runners.json (written by tedix runner serve --install) as a
child it restarts and stops; tedix host-agent runners lists them.
Requires decision capture for answer delivery. Log: ~/.tedix/supervisor.log.

tedix host-agent logs [--app] [--follow|-f] [-n <lines>]
  Print the last lines (default 50) of ~/.tedix/supervisor.log, or of
  supervisor.app.log (the Desktop app's output) with --app. --follow keeps
  printing new lines and survives the file being rotated or not yet created.`;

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
	// Questions belong to the signed-in user, never an exported agent identity.
	for (const key of AGENT_IDENTITY_ENV) {
		delete env[key];
		delete process.env[key];
	}
	const release = acquireLock(env);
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
		let reloadDeadline: number | undefined;
		let reloading = false;
		let exitCode = 0;
		// Started by the Tedix app: stop when the app is gone, also after a crash.
		const parent = Number(env.TEDIX_SUPERVISOR_PARENT);
		delete env.TEDIX_SUPERVISOR_PARENT;
		const appStarted = Number.isSafeInteger(parent) && parent > 1;
		const orphaned = () => appStarted && process.ppid !== parent;
		const managed =
			IS_STANDALONE_BUILD &&
			(appStarted || env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL);
		const installedVersion = newerInstalledVersion();
		const updatePid = join(configDir(env), SUPERVISOR_UPDATE_PID);
		if (managed) writeFileSync(updatePid, String(process.pid), { mode: 0o600 });
		const reloadFailed = () => {
			// Keep serving if launchd could not reload this binary.
			reloading = false;
			reloadDeadline = undefined;
			supervisorLog(
				env,
				"update: supervisor reload failed, resuming runner checks",
			);
		};
		let observedUpgrade = false;
		const tryReload = () => {
			if (stopped || reloading || reloadDeadline === undefined) return;
			// A replacement supervisor retires runners on the old binary. Give
			// them time to leave voluntarily, including any not yet adopted.
			if (runners?.waitingForUpdate() || machineTools?.isRunning()) {
				if (performance.now() < reloadDeadline) return;
				supervisorLog(
					env,
					"update: five-minute wait ended, proceeding with supervisor restart",
				);
			}
			if (appStarted) {
				supervisorLog(
					env,
					"update: stopping so the Tedix app starts the supervisor on the new CLI",
				);
				reloading = true;
				exitCode = SUPERVISOR_RELOAD_EXIT_CODE;
				stop();
				return;
			}
			reloading = startLaunchAgentReload(env, reloadFailed);
			if (!reloading) reloadFailed();
		};
		const requestReload = () => {
			if (!managed || stopped || reloadDeadline !== undefined) return;
			observedUpgrade = true;
			reloadDeadline = performance.now() + 5 * 60_000;
			supervisorLog(
				env,
				"update: waiting up to five minutes for runners and machine tools before restarting the supervisor",
			);
			tryReload();
		};
		// Runners are checked on their own clock: a slow question or lead pass
		// must not delay restarting a hung runner.
		let policyRefresh: Promise<void> | undefined;
		const paused = () => Boolean(readRunnersPause(configDir(env)));
		let pauseLogged = false;
		const checkRunners = async () => {
			try {
				if (reloadDeadline !== undefined) return tryReload();
				if (managed && !observedUpgrade && (await installedVersion()))
					return requestReload();
				if (stopped || reloadDeadline !== undefined) return;
				// Paused by the person: no runner runs, the read-only machine tools do.
				if (paused()) {
					if (!pauseLogged)
						supervisorLog(
							env,
							"runners: paused by the person; stopping runners",
						);
					pauseLogged = true;
					runners?.stop();
					machineTools?.tick();
					return;
				}
				pauseLogged = false;
				policyRefresh ??= runners
					?.refreshPolicies()
					.catch((error) =>
						supervisorLog(
							env,
							`runners: policy refresh failed: ${String(error).slice(0, 200)}`,
						),
					)
					.then(() => {
						if (!stopped && reloadDeadline === undefined) runners.tick();
					})
					.finally(() => {
						policyRefresh = undefined;
					})
					.catch((error) =>
						supervisorLog(
							env,
							`runners: tick failed: ${String(error).slice(0, 200)}`,
						),
					);
				machineTools?.tick();
			} catch (error) {
				supervisorLog(
					env,
					`runners: tick failed: ${(error as Error).message?.slice(0, 200)}`,
				);
			}
		};
		checkRunners();
		const runnerTimer = setInterval(checkRunners, HOST_AGENT_INTERVAL_MS);
		const healthTimer = setInterval(
			() => hostAgent.refreshHealth(true),
			LIVE_HEALTH_INTERVAL_MS,
		);
		const stopRetention = startRetention(env, HOST_AGENT_INTERVAL_MS);
		const stopUpdates = startCliUpdates(env, requestReload);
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
		const stop = () => {
			if (stopped) return;
			stopped = true;
			clearInterval(runnerTimer);
			clearInterval(healthTimer);
			stopRetention();
			stopUpdates();
			if (managed) rmSync(updatePid, { force: true });
			// Detached runners survive bootout and the replacement adopts them.
			if (!reloading) runners?.stop();
			machineTools?.stop();
			halt();
		};
		process.once("SIGTERM", stop);
		process.once("SIGINT", stop);
		while (!stopped) {
			// A question pass can take minutes; a stop does not wait for it.
			if (!paused()) await Promise.race([hostAgent.tick(), halted]);
			for (
				let waited = 0;
				waited < HOST_AGENT_INTERVAL_MS && !stopped;
				waited += 1000
			) {
				if (orphaned()) {
					supervisorLog(
						env,
						"the Tedix app that started this supervisor is gone",
					);
					stop();
					break;
				}
				await pause(1000);
			}
		}
		clearInterval(beatTimer);
		releaseAwake();
		supervisorLog(env, "supervisor stopped");
		// A pass still in progress would keep this process alive until it
		// ends, and whoever asked it to stop is waiting.
		release();
		process.exit(exitCode);
	} finally {
		release();
	}
}

/**
 * Install the latest stable release each hour. An explicit `tedix update`
 * can install an urgent release immediately. Runners pause pickup and wait
 * for active runs. A launchd supervisor reloads onto the new binary, and one the
 * Tedix app started exits for the app to start it again.
 * Set TEDIX_AUTO_UPDATE=0 to turn this off.
 */
export function startCliUpdates(
	env: NodeJS.ProcessEnv,
	installed: () => void,
	update = installNewerRelease,
): () => void {
	if (env.TEDIX_AUTO_UPDATE === "0") return () => {};
	// A successful install restarts this process. Keep the next check due at
	// the same time even if the app restarts the supervisor in between.
	const stamp = join(configDir(env), "supervisor-update-check");
	let delay = 0;
	try {
		const age = Date.now() - Number(readFileSync(stamp, "utf8"));
		if (age >= 0 && age < CLI_UPDATE_INTERVAL_MS)
			delay = CLI_UPDATE_INTERVAL_MS - age;
	} catch {
		// First check, or no usable record of the previous check.
	}
	let stopped = false;
	let lastSkip = "";
	const check = async () => {
		let nextDelay = CLI_UPDATE_INTERVAL_MS;
		try {
			const result = await update();
			if (result.outcome !== "skipped") {
				try {
					writeFileSync(stamp, String(Date.now()), { mode: 0o600 });
				} catch (error) {
					supervisorLog(env, `update: could not save check time: ${error}`);
				}
			}
			if (result.outcome === "installed") {
				supervisorLog(
					env,
					`update: installed Tedix CLI ${result.version} (was ${result.previous})`,
				);
				installed();
			} else if (result.outcome === "skipped" && result.reason !== lastSkip) {
				lastSkip = result.reason;
				supervisorLog(env, `update: automatic updates off: ${result.reason}`);
			}
		} catch (error) {
			nextDelay = CLI_UPDATE_RETRY_MS;
			supervisorLog(
				env,
				`update: check failed: ${String(error instanceof Error ? error.message : error).slice(0, 2048)}. Retrying in ${nextDelay / 60_000} minutes.`,
			);
		} finally {
			if (!stopped) timer = setTimeout(check, nextDelay);
		}
	};
	let timer = setTimeout(check, delay);
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}
