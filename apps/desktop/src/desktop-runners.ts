import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { isolatedDesktop } from "./channel";
import { restartSupervisor } from "./cli";
import type { DesktopPanel } from "./desktop-panel";
import type { createDesktopUpdates } from "./desktop-updates";
import { log } from "./log";
import { setMachineToolsPaused } from "./machine-tools-activity";
import {
	pauseRunners,
	removeLoginService,
	runnersPaused,
	runnersRunning,
	startRunners,
} from "./runners";
import { readRunners } from "./runners-file";
import { refreshSetup } from "./setup-state";
import { resumeTaskEnrollments } from "./setup-tasks";
import { configDir, lastLine } from "./shell";

export type DesktopRunners = ReturnType<typeof createDesktopRunners>;

/**
 * Runs this Mac's runners as the app's child process, through `tedix
 * supervise`: starting, pausing and restarting them, and keeping Open at
 * Login in step with whether this Mac runs tasks.
 */
export function createDesktopRunners({
	panel,
	ask,
}: {
	panel: DesktopPanel;
	ask: ReturnType<typeof createDesktopUpdates>["ask"];
}) {
	const { notes, publish, refresh } = panel;

	/** True when nothing runs, or the person agreed to stop what runs. */
	async function agreeToStop(what: string, runs: number): Promise<boolean> {
		if (runs === 0) return true;
		const { response } = await ask({
			message: `${runs === 1 ? "1 task is" : `${runs} tasks are`} running. ${what} and stop ${runs === 1 ? "it" : "them"}?`,
			buttons: [what, "Cancel"],
			defaultId: 1,
			cancelId: 1,
		});
		return response === 0;
	}

	/** Stops the runners this app runs and starts them again. */
	async function restartRunners(asked = false): Promise<void> {
		if (asked && !(await agreeToStop("Restart", panel.status?.activeRuns ?? 0)))
			return;
		if (process.platform === "darwin") {
			notes.busy = true;
			notes.lastOutput = "Running…";
			try {
				await publish();
				const result = await restartSupervisor();
				notes.lastOutput = result.ok
					? "Runners restarted"
					: lastLine(result.output) || "The runners did not start";
			} catch (error) {
				notes.lastOutput = `Could not restart runners: ${error instanceof Error ? error.message : String(error)}`;
			} finally {
				notes.busy = false;
				await refresh();
			}
			return;
		}
		notes.lastOutput = "Restart `tedix supervise` yourself on this system";
		await publish();
	}

	/** Pauses the runners; asks first when that stops running tasks. */
	async function pauseAsked(): Promise<void> {
		if (!(await agreeToStop("Pause", panel.status?.activeRuns ?? 0))) return;
		try {
			await pauseRunners();
			notes.lastOutput = "";
		} catch (error) {
			notes.lastOutput = `Could not pause runners: ${error instanceof Error ? error.message : String(error)}`;
		} finally {
			notes.busy = false;
			await refresh();
		}
	}

	/**
	 * Restarts one runner: its process ends and the supervisor starts it again
	 * by itself. The other runners and their tasks keep running.
	 */
	async function restartRunner(index: number): Promise<void> {
		if (isolatedDesktop) return;
		const status = panel.status;
		const runner = status?.runners.find((row) => row.index === index);
		if (!runner?.key || !/^[0-9a-f]{16}$/.test(runner.key)) return;
		const runs = status?.activeTasks.filter(
			(task) => task.executor === runner.executor,
		).length;
		if (!(await agreeToStop("Restart", runs ?? 0))) return;
		try {
			const record = JSON.parse(
				readFileSync(
					join(configDir(), "supervisor", "runners", `${runner.key}.json`),
					"utf8",
				),
			) as { pid?: unknown };
			const pid = Number(record.pid);
			if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("no process");
			try {
				process.kill(-pid, "SIGTERM");
			} catch {
				process.kill(pid, "SIGTERM");
			}
			log(`runners: restarting the ${runner.executor} runner (pid ${pid})`);
			notes.lastOutput = "";
		} catch (error) {
			notes.lastOutput = `Could not restart ${runner.executor}: ${error instanceof Error ? error.message : String(error)}`;
		}
		await refresh();
	}

	/** The runners start when none run; a pause the person made stays. */
	async function startRunnersIfStopped(): Promise<void> {
		if (runnersRunning()) return;
		const result = await startRunners({ keepPaused: runnersPaused() });
		if (!result.ok) log(`runners: not started (${lastLine(result.output)})`);
	}

	async function startTaskRunners(): Promise<void> {
		matchOpenAtLogin();
		await startRunnersIfStopped();
	}

	async function refreshSetupAndResume(): Promise<void> {
		await refreshSetup(true);
		await resumeTaskEnrollments(startTaskRunners);
	}

	/**
	 * Tasks run only while Tedix is open, so a Mac that runs tasks opens Tedix at
	 * login: switching an agent on for tasks turns Open at login on, and switching
	 * off the last one turns it off again. Settings shows the result.
	 */
	function matchOpenAtLogin(): void {
		if (isolatedDesktop || process.platform !== "darwin" || !app.isPackaged)
			return;
		const wanted = readRunners().some((entry) => entry.enabled);
		if (app.getLoginItemSettings().openAtLogin === wanted) return;
		app.setLoginItemSettings({ openAtLogin: wanted });
		log(
			`login: Open at login ${wanted ? "on: this Mac runs tasks" : "off: no agent runs tasks"}`,
		);
	}

	/**
	 * The first start on a Mac that ran the runners with the CLI's login
	 * service removes that service and opens Tedix at login instead, so the
	 * runners still start at login. A Mac without runners starts them from
	 * Set up this Mac.
	 */
	async function takeOverRunners(): Promise<void> {
		if (process.platform !== "darwin") return;
		const tookOver = await removeLoginService();
		if (tookOver && app.isPackaged && !app.getLoginItemSettings().openAtLogin) {
			app.setLoginItemSettings({ openAtLogin: true });
			log("start: Tedix opens at login now, in place of the login service");
		}
		const status = await panel.loadedStatus();
		if (!tookOver && status.runners.length === 0) return;
		// Paused by the person: the runners stay stopped until Resume.
		const result = await startRunners({ keepPaused: runnersPaused() });
		if (!result.ok) log(`runners: not started (${lastLine(result.output)})`);
		await refresh();
	}

	/** Writes or removes the file the machine-tools process checks on every call. */
	async function pauseMachineTools(paused: boolean): Promise<void> {
		try {
			setMachineToolsPaused(configDir(), paused);
			log(`machine tools: ${paused ? "paused" : "resumed"}`);
		} catch (error) {
			notes.lastOutput = error instanceof Error ? error.message : String(error);
			log(
				`machine tools: could not finish ${paused ? "pausing" : "resuming"}: ${notes.lastOutput}`,
			);
		}
		await refresh();
	}

	return {
		agreeToStop,
		matchOpenAtLogin,
		pauseAsked,
		pauseMachineTools,
		refreshSetupAndResume,
		restartRunner,
		restartRunners,
		startRunnersIfStopped,
		startTaskRunners,
		takeOverRunners,
	};
}
