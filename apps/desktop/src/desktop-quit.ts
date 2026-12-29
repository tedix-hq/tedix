import { app, globalShortcut, powerMonitor, WebContentsView } from "electron";
import type { createDesktopUpdates } from "./desktop-updates";
import { windowState } from "./desktop-window-state";
import { stopBundledLocal } from "./local-service";
import { stopFolderTasks } from "./local-workspace";
import { log } from "./log";
import { startExitGuard } from "./quit-guard";
import { runnersRunning } from "./runner-state";
import { leaveRunners, stopRunners } from "./runners";
import { readyVersion, restartToUpdate } from "./update";
import { saveOpenFiles } from "./save-open-files";

/**
 * Who asked the app to quit, for the log. Without one of the app's own Quit
 * items or a TERM signal, it was the Dock, an update, or macOS itself.
 */
export const quit = { source: "the Dock or macOS" };

export function quitFrom(source: string): void {
	quit.source = source;
	app.quit();
}

/**
 * How the app quits: a quit by hand while tasks run asks first, a downloaded
 * update installs on the way out, and this Mac's runners stop before the app
 * ends. A restart into an update leaves them running for the new version, as
 * does a TERM signal, which installers send to replace the app. Each step is
 * logged, so a stall shows where it stopped.
 */
export function registerQuitHandlers({
	activeRuns,
	updates,
}: {
	activeRuns: () => number;
	updates: Pick<
		ReturnType<typeof createDesktopUpdates>,
		"ask" | "question" | "questionClosing"
	>;
}): void {
	/** Ends the app if a quit has not finished after the runners stopped. */
	let quitTimer: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Once the runners are stopped nothing may hold the quit: a page that asks
	 * to stay open, a quit macOS answered before the runners stopped, anything
	 * else gets five seconds, then the app exits anyway.
	 */
	function exitSoon(): void {
		if (quitTimer) return;
		// From outside the app as well: a quit that stalls stops this timer too.
		startExitGuard(process.pid, 8);
		quitTimer = setTimeout(() => {
			log("quit: still open five seconds after the runners stopped; exiting");
			// This exit skips will-quit, which stops both.
			stopFolderTasks();
			stopBundledLocal();
			app.exit(0);
		}, 5000);
	}
	/** Set once the person agreed to stop running tasks by quitting. */
	let quitAgreed = false;
	let quitAsking = false;
	/** A downloaded update is being put in place as the app quits. */
	let installingOnQuit = false;

	/**
	 * A quit by hand while tasks run asks first, so a stray Cmd+Q does not stop
	 * the work on this Mac. Updates and TERM signals quit without asking.
	 */
	async function askToQuit(): Promise<void> {
		// Quit again while the question is open: the person means it.
		if (quitAsking) {
			log("quit: asked again while the question was open; quitting");
			quitAgreed = true;
			updates.question?.settle({ response: 1, checkboxChecked: false });
			return;
		}
		const runs = activeRuns();
		log(`quit: asking first, ${runs} running`);
		quitAsking = true;
		const { response } = await updates.ask({
			message: `${runs === 1 ? "1 task is" : `${runs} tasks are`} running. Quit Tedix?`,
			detail: `${runs === 1 ? "It continues" : "They continue"} where ${runs === 1 ? "it" : "they"} stopped when you open Tedix again.`,
			buttons: ["Cancel", "Quit"],
			defaultId: 0,
			cancelId: 0,
		});
		quitAsking = false;
		if (windowState.quitting) return;
		if (response !== 1) return log("quit: cancelled, tasks keep running");
		log("quit: confirmed");
		quitAgreed = true;
		app.quit();
	}

	process.on("SIGTERM", () => quitFrom("a TERM signal"));
	powerMonitor.on("shutdown", () => {
		quit.source = "macOS shutting down";
	});
	// A quit by hand stops this Mac's runners first: they are this app's child.
	app.on("before-quit", (event) => {
		const byHand = ![
			"an update",
			"a TERM signal",
			"macOS shutting down",
		].includes(quit.source);
		// Runs on this Mac count whoever started them; quitting only stops
		// them when this app owns the supervisor child.
		if (
			!windowState.quitting &&
			byHand &&
			!quitAgreed &&
			runnersRunning() &&
			activeRuns() > 0
		) {
			event.preventDefault();
			return void askToQuit();
		}
		if (!windowState.quitting) {
			log(`quit: asked by ${quit.source}`);
			windowState.quitting = true;
			// macOS takes a held quit for a refusal to shut down.
			if (quit.source !== "macOS shutting down") {
				event.preventDefault();
				const pages = [
					windowState.os?.webContents,
					...(windowState.localWindow?.contentView.children ?? []).map((view) =>
						view instanceof WebContentsView ? view.webContents : undefined,
					),
					...[...windowState.chatWindows].map((chat) =>
						chat.isDestroyed() ? undefined : chat.webContents,
					),
				];
				return void Promise.all(pages.map(saveOpenFiles)).then(() => {
					log("quit: open files saved");
					app.quit();
				});
			}
		}
		// A downloaded update installs on the way out, like Goose and
		// Sparkle; the next start is the new version. Not when macOS shuts
		// down or the app is signalled: the swap could be cut off midway.
		if (byHand && readyVersion() && !installingOnQuit) {
			installingOnQuit = true;
			event.preventDefault();
			void restartToUpdate(false)
				.catch((error: Error) =>
					log(`update: not installed on quit (${error.message})`),
				)
				.finally(() => app.quit());
			return;
		}
		if (!runnersRunning()) {
			exitSoon();
			return void stopRunners();
		}
		if (["an update", "a TERM signal"].includes(quit.source)) {
			leaveRunners();
			return exitSoon();
		}
		event.preventDefault();
		log("quit: stopping this Mac's runners first");
		void stopRunners().finally(async () => {
			log("quit: runners stopped");
			exitSoon();
			// A question answered a moment ago is still closing its window;
			// the quit waits for that, briefly, rather than run into it.
			await Promise.race([
				updates.questionClosing,
				new Promise((resolve) => setTimeout(resolve, 1000)),
			]);
			log("quit: closing the app");
			app.quit();
		});
	});
	app.on("window-all-closed", () => {
		if (windowState.quitting) log("quit: windows closed");
	});
	app.on("will-quit", () => {
		globalShortcut.unregisterAll();
		if (windowState.quitting) log("quit: about to exit");
	});
	app.on("quit", () => log("quit: exited"));
}
