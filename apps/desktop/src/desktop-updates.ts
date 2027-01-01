import { computer } from "./computer";
import { join } from "node:path";
import { app, nativeTheme, shell, type WebPreferences } from "electron";
import type { UpdateView } from "./api";
import { desktopBuiltAt, desktopChannel, desktopName } from "./channel";
import {
	cliProgress,
	lookForCliUpdate,
	noteUpdateClick,
	restartSupervisor,
	takeUpdateClick,
	type UpdateClick,
	updateCli,
} from "./cli";
import { createDesktopQuestion } from "./desktop-question";
import { createUpdateEntry } from "./desktop-update-entry";
import { tell, windowState } from "./desktop-window-state";
import { log } from "./log";
import { discardNextRuntime, prepareNextRuntime } from "./local-service";
import {
	runnersRunning,
	runnersStarting,
	supervisorWatchesUpdates,
} from "./runner-state";
import { readRunnerFile } from "./runners-file";
import { saveSettings, settings } from "./setup-runtime";
import { refreshSetup, setupState } from "./setup-state";
import {
	discardOutdatedUpdate,
	downloadPercent,
	downloadUpdate,
	preparingUpdate,
	readyVersion,
	restartToUpdate,
} from "./update";
import { type FoundUpdate, findUpdate } from "./update-feed";
import { problemOf, problemText, type UpdateProblem } from "./update-problem";
import { DOWNLOAD_PAGE, downloadsByHand } from "./update-install-location";
import { isNewer, isNewerNightly, oldVersionReminder } from "./version";

/** Whether every runner here was read and none of them runs a task. */
export async function noTasksRun(): Promise<boolean> {
	const { loadStatus } = await import("./status");
	const status = await loadStatus(true).catch(() => undefined);
	return Boolean(
		status?.cliFound &&
		!status.runnerFileProblem &&
		!status.notes.length &&
		status.runners.every((row) => !row.enabled || row.key) &&
		status.activeRuns === 0,
	);
}

export function createDesktopUpdates({
	root,
	localPage,
	quit,
	cloudWaits,
	refreshMenu,
	showLocalUpdate,
	publish,
	refresh,
	openSettings,
	showRestarting,
	hideRestarting,
	waitForPage,
	pageToReopen,
}: {
	root: string;
	localPage: WebPreferences;
	quit: { source: string };
	cloudWaits: () => boolean;
	refreshMenu: () => void;
	/** The bar of Tedix on this Mac shows the entry too: it has no sidebar. */
	showLocalUpdate: (view: UpdateView) => void;
	publish: () => Promise<void>;
	refresh: () => Promise<void>;
	openSettings: (section: "updates") => void;
	showRestarting: (dark: boolean) => Promise<void>;
	hideRestarting: () => void;
	waitForPage: () => Promise<void>;
	/** The page open now, for the start after an update. */
	pageToReopen: () => string | undefined;
}) {
	const entry = createUpdateEntry({
		updateView,
		applyUpdate,
		refreshMenu,
		showLocalUpdate,
		publish,
	});
	const { overlay, publishUpdate } = entry;
	const prompt = createDesktopQuestion(root, localPage);

	/** How the last look for updates ended: "Up to date" or why it failed. */
	let lastCheck: string | undefined;
	/** The newer version the person was last told to download. */
	let toldToDownload: string | undefined;
	let lastCheckAt: number | undefined;

	let applying: string | undefined;
	/** Why applying an update did not finish. */
	let failure: string | undefined;
	const newerApp = desktopChannel === "nightly" ? isNewerNightly : isNewer;
	let pendingApp = settings().pendingAppUpdate;
	const recordedAppFailure = () =>
		pendingApp
			? `Tedix ${pendingApp.version}: ${pendingApp.reason}`
			: undefined;
	function rememberUpdate(next: typeof pendingApp) {
		pendingApp = next;
		try {
			saveSettings({ pendingAppUpdate: next });
		} catch {
			log("update: could not save the restart result");
		}
	}
	if (pendingApp) {
		if (
			typeof pendingApp.version === "string" &&
			typeof pendingApp.reason === "string" &&
			newerApp(pendingApp.version, app.getVersion())
		)
			failure = recordedAppFailure();
		else rememberUpdate(undefined);
	}
	/** Why the last download or restart into the downloaded app failed. */
	let fetchFailure: string | undefined;
	/** The kind of the failure that reads `reason`, when it is known. */
	let known: { reason: string; problem: UpdateProblem } | undefined;
	function noteProblem(reason: string, error: unknown): void {
		const problem = problemOf(error);
		known = problem && { reason, problem };
	}
	/** A check failure is actionable only when no verified update is ready. */
	let checkFailure: string | undefined;
	/** A manual check can join a background check already in progress. */
	let updateCheck: { requestedFrom?: "menu" | "settings" } | undefined;
	/** The version this start updated to, for the one-time "Updated to …" line. */
	let updatedTo: string | undefined;
	let pageDark = nativeTheme.shouldUseDarkColors;

	/** The update without a click: under way, or failed so the button offers it. */
	let quietUpdate: "trying" | "failed" | undefined;

	/** Whether this computer does no agent work. */
	function toolUnused(): boolean {
		const { entries, problem } = readRunnerFile();
		return (
			!problem &&
			!entries.some((entry) => entry.enabled) &&
			!runnersRunning() &&
			!runnersStarting()
		);
	}

	/**
	 * Whether the command-line tool can change without a click: nothing here
	 * uses it, or its runners are idle and move to the new version themselves.
	 */
	async function toolIdle(): Promise<boolean> {
		return toolUnused() || (supervisorWatchesUpdates() && (await noTasksRun()));
	}

	function newerCli(): string | undefined {
		const { kind, offer, version } = setupState().cli;
		return kind === "included" && version ? offer : undefined;
	}

	/**
	 * A newer command-line tool that waits for a click, when
	 * `~/.local/bin/tedix` is the app's copy.
	 */
	function cliOffer(): string | undefined {
		if (quietUpdate === "trying") return;
		return quietUpdate === "failed" || !toolUnused() ? newerCli() : undefined;
	}

	/** Puts a newer command-line tool in place while no task runs here. */
	async function updateIdleTool(): Promise<void> {
		if (applying || windowState.quitting || !newerCli() || !(await toolIdle()))
			return;
		await updateCli(toolIdle);
		// The old version is still on record until this ends: no button before.
		await refreshSetup(false, cloudWaits());
		quietUpdate = cliProgress().last?.ok === false ? "failed" : undefined;
	}

	/** Where the app makes no request by itself, an old version says so. */
	function reminder(): string | undefined {
		if (!cloudWaits() || desktopChannel === "local") return;
		return oldVersionReminder(desktopBuiltAt, lastCheckAt);
	}

	function updateView(): UpdateView {
		const dark = pageDark;
		const place = !overlay.sidebarSpot
			? "corner"
			: overlay.sidebarSpot.rail
				? "rail"
				: "sidebar";
		const view = { dark, place } as const;
		if (applying) {
			const step = cliProgress().updating ?? "";
			const text = /^(Restarting|Waiting)/.test(step)
				? "Restarting…"
				: applying;
			return { ...view, kind: "working", text, label: text };
		}
		if (failure || fetchFailure) {
			const said =
				known && (known.reason === failure || known.reason === fetchFailure)
					? problemText(known.problem, app.getLocale())
					: undefined;
			return {
				...view,
				kind: "failed",
				text: said?.text ?? "Update failed · Try again",
				label: said?.label ?? "Update failed. Try again",
			};
		}
		const percent = downloadPercent();
		if (percent !== undefined && !readyVersion()) {
			const text = preparingUpdate()
				? "Preparing update…"
				: `Downloading update… ${percent}%`;
			return { ...view, kind: "working", text, label: text };
		}
		// Check for Updates… shows on the entry at once, not only in the menu.
		if (updateCheck?.requestedFrom && !readyVersion() && !cliOffer()) {
			const text = "Checking for updates…";
			return { ...view, kind: "working", text, label: text };
		}
		if (updatedTo && !readyVersion() && !cliOffer() && !checkFailure) {
			const text = `Updated to ${updatedTo}`;
			return { ...view, kind: "done", text, label: text };
		}
		const version = readyVersion();
		if (!version && !cliOffer()) {
			if (checkFailure)
				return {
					...view,
					kind: "failed",
					text: "Couldn’t check for updates",
					label: "Couldn’t check for updates. Try again",
				};
			const text = reminder() ?? "";
			return { ...view, kind: text ? "reminder" : "hidden", text, label: text };
		}
		return {
			...view,
			kind: "ready",
			text: version ? "Restart to update" : "Update ready",
			label: version ? `Restart and install ${version}` : "Update Tedix",
		};
	}

	function reportUpdateResult(line: string, failed = false): void {
		log(`update: ${line}`);
		if (
			!windowState.quitting &&
			(cloudWaits() || !windowState.mainWindow?.isVisible())
		)
			void tell(failed ? "Update needs attention" : "Update finished", line);
	}

	/**
	 * Puts the newest command-line tool in place and reloads the background
	 * service. Only ever reached from the person's click on the update entry or
	 * Check for Updates…: directly, or on the start that follows it (see
	 * `takeUpdateClick`).
	 */
	async function applyCommandLineTool(appUpdated: boolean): Promise<void> {
		const from = Date.now();
		if (newerCli()) {
			await updateCli();
			await refreshSetup(false, cloudWaits());
			const last = cliProgress().last;
			if (last && !last.ok) throw new Error(last.text);
		}
		const { version } = setupState().cli;
		const parts = [
			appUpdated && `Tedix ${app.getVersion()}`,
			version && `command-line tool ${version}`,
		].filter((part): part is string => Boolean(part));
		if (!parts.length) return;
		const names = parts.join(" and ");
		reportUpdateResult(
			`${names[0]!.toUpperCase()}${names.slice(1)} ${parts.length > 1 ? "are" : "is"} in use.${
				cliProgress().reloadedAt >= from
					? ` Apps on this ${computer} reconnected.`
					: ""
			}`,
		);
	}

	/** Runs one of the entry's jobs and shows how it ended. */
	async function working(
		text: string,
		job: () => Promise<void>,
	): Promise<void> {
		if (applying) return;
		applying = text;
		failure = undefined;
		publishUpdate();
		try {
			await job();
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
			noteProblem(failure, error);
			const problem = problemOf(error);
			reportUpdateResult(
				problem?.kind === "space"
					? problemText(problem, app.getLocale())!.label
					: `${failure} Use the Tedix menu to try again.`,
				true,
			);
		}
		applying = undefined;
		await refresh();
	}

	/**
	 * Applies what is ready, after the person chose it. With a newer app it
	 * restarts into it, and the note it leaves lets that start put the newest
	 * command-line tool in place. With only a newer command-line tool it does
	 * that now, without a restart.
	 */
	function updateNow(): Promise<void> {
		return working("Updating…", async () => {
			const target = readyVersion();
			if (target) {
				// The next start reopens this page and looks the same until it has.
				const page = pageToReopen();
				const before = quit.source;
				rememberUpdate({
					version: target,
					reason: "Tedix reopened without installing this version. Try again.",
				});
				try {
					noteUpdateClick(page, pageDark);
					await showRestarting(pageDark);
					quit.source = "an update";
					await restartToUpdate();
					// If the app is still running after a minute, restore the controls
					// and discard the click just as for a failed copy.
					await new Promise((done) => setTimeout(done, 60_000).unref());
					throw new Error("Tedix did not restart. Try again.");
				} catch (error) {
					const reason =
						error instanceof Error ? error.message : "Installation failed.";
					rememberUpdate({ version: target, reason });
					throw new Error(`Tedix ${target}: ${reason}`, { cause: error });
				} finally {
					quit.source = before;
					takeUpdateClick();
					hideRestarting();
				}
			}
			await applyCommandLineTool(false);
		});
	}

	/** Apply a ready update, retry the failed step or follow the reminder. */
	async function applyUpdate(): Promise<void> {
		if (applying) return;
		// After a failed download or check, a click looks and downloads again,
		// then updates.
		if (
			!failure &&
			(fetchFailure || (checkFailure && !readyVersion() && !cliOffer()))
		) {
			return checkForUpdates(true);
		}
		// After a failed update, a click tries again; runners that stayed down
		// are started again first.
		if (failure) {
			if (pendingApp && !readyVersion()) return checkForUpdates(true);
			const down = cliProgress().last?.down;
			failure = undefined;
			publishUpdate();
			if (down)
				return working("Restarting…", async () => {
					const result = await restartSupervisor();
					if (!result.ok)
						throw new Error(
							`This ${computer} couldn’t resume work after the update.`,
						);
					reportUpdateResult(`This ${computer} can receive work again.`);
				});
			if (!readyVersion() && !cliOffer()) return checkForUpdates(true);
		}
		// No question: the person chose to update, and running tasks keep going
		// (their runner restarts on the new version when the task ends).
		if (readyVersion() || cliOffer()) return updateNow();
		if (reminder()) return checkForUpdates(true);
	}

	/** Downloads and checks the found app in the background. */
	async function download(found: FoundUpdate): Promise<boolean> {
		fetchFailure = undefined;
		try {
			// The menus and the entry show how far it is, about ten times a second.
			await downloadUpdate(found, publishUpdate, prepareNextRuntime);
			publishUpdate();
			return true;
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			log(`update: download failed (${reason})`);
			const problem = problemOf(error);
			// A full disk is the person's to fix: say how much, not what threw.
			fetchFailure =
				problem?.kind === "space"
					? problemText(problem, app.getLocale())!.label
					: `The update did not download: ${reason}`;
			noteProblem(fetchFailure, error);
			publishUpdate();
			return false;
		}
	}

	/**
	 * Looks for a newer app and command-line tool and downloads a newer app in
	 * the background. It applies only a command-line tool while no task runs;
	 * any other newer version brings up the update entry. `asked`: the person
	 * chose Check for Updates…, so it updates like a click on the entry, or says
	 * Tedix is up to date.
	 */
	async function checkForUpdates(
		asked: boolean,
		inSettings = false,
	): Promise<void> {
		// A copy the person replaces by hand only reads the release list, so it
		// looks during setup too.
		if (
			applying ||
			updateCheck?.requestedFrom ||
			(!asked && cloudWaits() && !downloadsByHand)
		)
			return;
		const running = updateCheck;
		const check = (updateCheck ??= {});
		if (asked) {
			check.requestedFrom = inSettings ? "settings" : "menu";
			publishUpdate();
		}
		if (running) return;
		const from = Date.now();
		log(
			`update: checking (${!asked ? "by itself" : inSettings ? "asked in Settings" : "asked from the menu"})`,
		);
		let unavailable: string | undefined;
		let toDownload: string | undefined;
		let checkProblem: string | undefined;
		let fetched = Promise.resolve(true);
		// A button already on screen stays until the update is done.
		if (!cliOffer()) quietUpdate = "trying";
		try {
			let found: FoundUpdate | undefined;
			try {
				const result = await findUpdate();
				if (result.kind === "unavailable") unavailable = result.reason;
				if (result.kind === "download") {
					toDownload = result.version;
					unavailable = `Tedix ${result.version} is available at ${DOWNLOAD_PAGE}`;
				}
				if (!applying && !windowState.quitting) {
					found = result.kind === "found" ? result.update : undefined;
					discardOutdatedUpdate(found);
					if (!readyVersion() && downloadPercent() === undefined)
						await discardNextRuntime().catch(() => {});
					const recorded = recordedAppFailure();
					if (recorded && result.kind !== "unavailable")
						if (found?.version === pendingApp?.version) failure ??= recorded;
						else if (failure === recorded) failure = undefined;
				}
			} catch (error) {
				checkProblem = `Could not check for updates: ${error instanceof Error ? error.message : String(error)}. Try again later.`;
			}
			// The app downloads while the command-line tool is looked up; the
			// download shows its own percent, so the check does not wait on it.
			fetched =
				found && readyVersion() !== found.version
					? download(found)
					: Promise.resolve(true);
			// Read the installed version only after the release list is current.
			const cliProblem = await Promise.race([
				lookForCliUpdate().then(async (reason) => {
					await refreshSetup(false, cloudWaits());
					const { cli } = setupState();
					if (cli.kind === "included" && !cli.version)
						return "Could not read the installed command-line tool version.";
					return reason;
				}),
				new Promise<string>((done) =>
					setTimeout(
						() => done("The command-line tool check timed out. Try again."),
						CHECK_MS,
					).unref(),
				),
			]);
			checkProblem ??= cliProblem;
		} catch (error) {
			checkProblem ??= `Could not check for updates: ${error instanceof Error ? error.message : String(error)}. Try again later.`;
		}
		const downloadFailed = !(await fetched);
		await updateIdleTool();
		if (quietUpdate === "trying") quietUpdate = undefined;
		updateCheck = undefined;
		checkFailure = checkProblem;
		const failed = Boolean(checkProblem || downloadFailed);
		const problem = fetchFailure ?? checkProblem ?? unavailable;
		lastCheck = checkProblem ?? unavailable ?? "Up to date";
		lastCheckAt = Date.now();
		log(
			`update: check ended in ${Math.round((Date.now() - from) / 1000)} s: ${problem || (readyVersion() ? `${readyVersion()} is ready` : "up to date")}`,
		);
		// Retry transient checks and downloads sooner than the hourly check.
		clearTimeout(checkAgain);
		if (failed)
			checkAgain = setTimeout(
				() => void checkForUpdates(false),
				5 * 60_000,
			).unref();
		publishUpdate();
		// Said once for each version, and again whenever the person asks.
		if (
			toDownload &&
			!windowState.quitting &&
			(asked || toldToDownload !== toDownload)
		) {
			toldToDownload = toDownload;
			void publish();
			const choice = await tell(
				`Tedix ${toDownload} is available`,
				`You’re using ${desktopName} ${app.getVersion()}. This copy doesn’t update itself: download and install the new version.`,
				["Open download page", "Later"],
			);
			if (choice === 0) void shell.openExternal(DOWNLOAD_PAGE);
			return;
		}
		if (check.requestedFrom !== "menu" || windowState.quitting)
			return void publish();
		if (!failed && (readyVersion() || cliOffer())) {
			fetchFailure = undefined;
			return applyUpdate();
		}
		if (failed && (readyVersion() || cliOffer()) && !fetchFailure) {
			openSettings("updates");
			return void publish();
		}
		// Setup and local workspaces have no Tedix OS sidebar to show the result.
		if (cloudWaits() || !windowState.mainWindow?.isVisible()) {
			void publish();
			if (!problem) {
				await tell(
					"Tedix is up to date",
					`You’re using ${desktopName} ${app.getVersion()}.`,
				);
			} else if (failed || fetchFailure) {
				const retry = await tell(
					fetchFailure
						? "Update failed"
						: "Couldn’t finish checking for updates",
					problem,
					["Try again", "Cancel"],
				);
				if (retry === 0 && !windowState.quitting) return checkForUpdates(true);
			} else await tell("Update unavailable", problem);
			return;
		}
		if (failed) return void publish();
		openSettings("updates");
		void publish();
	}
	/** How old the last look may be before coming back to the window looks again. */
	const FOCUS_CHECK_MS = 15 * 60_000;
	/** The sooner look after one that failed; the hourly one stays as it is. */
	let checkAgain: ReturnType<typeof setTimeout> | undefined;
	/** How long a check waits for the command-line tool and setup state. */
	const CHECK_MS = 60_000;

	const UPDATED_MS = 10_000;
	async function sayUpdated(): Promise<void> {
		await waitForPage();
		updatedTo = app.getVersion();
		publishUpdate();
		setTimeout(() => {
			updatedTo = undefined;
			publishUpdate();
		}, UPDATED_MS);
	}

	function checkOnFocus(): void {
		// Until the runners are up, nobody can tell that no task runs, and the
		// update would ask for a click. The first scheduled check comes soon.
		if (runnersStarting()) return;
		if (Date.now() - (lastCheckAt ?? 0) > FOCUS_CHECK_MS)
			void checkForUpdates(false);
	}

	async function finishClickedUpdate(clicked: UpdateClick): Promise<void> {
		log("update: this start follows a click to update");
		const newer = desktopChannel === "nightly" ? isNewerNightly : isNewer;
		if (!clicked.from || !newer(app.getVersion(), clicked.from)) {
			failure ??= "Tedix reopened without installing the update. Try again.";
			reportUpdateResult(failure, true);
			publishUpdate();
		} else {
			await working("Updating…", async () => {
				checkFailure = await lookForCliUpdate();
				await refreshSetup(false, cloudWaits());
				if (checkFailure && !newerCli()) {
					reportUpdateResult(
						`Tedix ${app.getVersion()} is installed. ${checkFailure}`,
						true,
					);
					return;
				}
				await applyCommandLineTool(true);
			});
			if (windowState.restoring && !failure && !fetchFailure) void sayUpdated();
		}
	}

	function registerUpdateHandlers(): void {
		entry.registerHandlers();
		prompt.registerHandlers();
	}

	/**
	 * The app and the command-line tool have their own releases. By itself
	 * the app at most asks, downloads a newer app and reads which
	 * command-line tool is published. Applying either takes a click, except a
	 * command-line tool while no task runs here (`toolIdle`).
	 */
	function scheduleUpdateChecks(): void {
		setTimeout(() => void checkForUpdates(false), 10_000);
		setInterval(() => void checkForUpdates(false), 60 * 60_000);
	}

	return {
		applyUpdate,
		ask: prompt.ask,
		checkForUpdates,
		checkOnFocus,
		cliOffer,
		findSidebar: entry.findSidebar,
		finishClickedUpdate,
		noteEntry: entry.noteEntry,
		overlay,
		publishUpdate,
		registerUpdateHandlers,
		restoreSidebarRoom: entry.restoreSidebarRoom,
		scheduleUpdateChecks,
		updateView,
		watchSidebar: entry.watchSidebar,
		get lastCheck() {
			return lastCheck;
		},
		get lastCheckAt() {
			return lastCheckAt;
		},
		get applying() {
			return applying;
		},
		get updateCheck() {
			return updateCheck;
		},
		get failure() {
			return failure;
		},
		get recordedAppFailure() {
			return recordedAppFailure();
		},
		get fetchFailure() {
			return fetchFailure;
		},
		get checkFailure() {
			return checkFailure;
		},
		get question() {
			return prompt.current;
		},
		get questionClosing() {
			return prompt.closing;
		},
		setUpdateButton: entry.setUpdateButton,
		setPageDark(dark: boolean) {
			pageDark = dark;
		},
		recordPanelUpdate: entry.recordPanelUpdate,
	};
}
