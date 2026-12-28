import { computer } from "./computer";
import { runsRunners } from "./platform";
import { app } from "electron";
import { isolatedDesktop } from "./channel";
import { restartSupervisor } from "./cli";
import type { DesktopPanel } from "./desktop-panel";
import type { createDesktopUpdates } from "./desktop-updates";
import { log } from "./log";
import { setMachineToolsPaused } from "./machine-tools-activity";
import { runnersPaused, runnersRunning } from "./runner-state";
import { pauseRunners, removeLoginService, startRunners } from "./runners";
import { readRunners } from "./runners-file";
import { refreshSetup, setupState } from "./setup-state";
import { resumeTaskEnrollments } from "./setup-tasks";
import { configDir, findTedix, lastLine, run } from "./shell";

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
	const restartState = { pending: false, error: "" };

	function reportPanelError(error: unknown): void {
		log(`runners: could not update desktop state: ${String(error)}`);
	}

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
		if (restartState.pending) return;
		if (!runsRunners) {
			notes.lastOutput = "Restart `tedix supervise` yourself on this system";
			void publish().catch(reportPanelError);
			return;
		}
		restartState.pending = true;
		try {
			if (
				asked &&
				!(await agreeToStop("Restart", panel.status?.activeRuns ?? 0))
			)
				return;
			restartState.error = "";
			notes.busy = true;
			notes.lastOutput = "Running…";
			// Panel publication can wait on status or model reads. A click starts
			// the supervisor operation without waiting on those reads.
			const restart = restartSupervisor();
			void publish().catch(reportPanelError);
			const result = await restart;
			if (!result.ok)
				throw new Error(
					lastLine(result.output) ||
						`This ${computer} couldn’t start receiving work`,
				);
			notes.lastOutput = `This ${computer} can receive work again`;
		} catch (error) {
			restartState.error = `Could not resume work on this ${computer}: ${error instanceof Error ? error.message : String(error)}`;
			notes.lastOutput = restartState.error;
			log(`runners: ${restartState.error}`);
		} finally {
			restartState.pending = false;
			notes.busy = false;
			void refresh().catch(reportPanelError);
		}
	}

	/** Pauses the runners; asks first when that stops running tasks. */
	async function pauseAsked(): Promise<void> {
		if (
			restartState.pending ||
			!(await agreeToStop("Pause", panel.status?.activeRuns ?? 0)) ||
			restartState.pending
		)
			return;
		try {
			await pauseRunners();
			restartState.error = "";
			notes.lastOutput = "";
		} catch (error) {
			notes.lastOutput = `Could not pause work on this ${computer}: ${error instanceof Error ? error.message : String(error)}`;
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
			const tedix = findTedix();
			if (!tedix) throw new Error("Tedix command-line tool not found");
			const result = await run(
				tedix,
				["supervise", "runners", "restart", runner.key, "--require-running"],
				{ timeoutMs: 15_000 },
			);
			if (!result.ok)
				throw new Error(lastLine(result.output) || "The app did not restart");
			log(`runners: ${lastLine(result.output)}`);
			notes.lastOutput = "";
		} catch (error) {
			const name =
				setupState().tools.find((tool) => tool.executor === runner.executor)
					?.name ?? "the app";
			notes.lastOutput = `Could not restart ${name}: ${error instanceof Error ? error.message : String(error)}`;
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
	 * Starts this computer's saved runners when the app opens. The first start
	 * on a Mac that ran them with the CLI's login service removes that service
	 * and opens Tedix at login instead, so they still start at login; other
	 * systems have no such service. A computer without runners starts them from
	 * its setup.
	 */
	async function takeOverRunners(): Promise<void> {
		if (!runsRunners) return;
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
		restartState: restartState as Readonly<typeof restartState>,
		startRunnersIfStopped,
		startTaskRunners,
		takeOverRunners,
	};
}
