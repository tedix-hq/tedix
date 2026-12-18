import { join } from "node:path";
import {
	app,
	BrowserWindow,
	ipcMain,
	nativeTheme,
	screen,
	type WebContentsView,
	type WebPreferences,
} from "electron";
import type { QuestionView, UpdateView } from "./api";
import { desktopChannel, desktopName } from "./channel";
import {
	cliProgress,
	lookForCliUpdate,
	noteUpdateClick,
	restartSupervisor,
	takeUpdateClick,
	type UpdateClick,
	updateCli,
} from "./cli";
import { tell, windowColour, windowState } from "./desktop-window-state";
import { log } from "./log";
import { isOsPage } from "./navigation";
import { saveSettings, settings } from "./setup-runtime";
import { refreshSetup, setupState } from "./setup-state";
import {
	discardOutdatedUpdate,
	downloadPercent,
	downloadUpdate,
	type FoundUpdate,
	findUpdate,
	readyVersion,
	restartToUpdate,
} from "./update";
import { isNewer, isNewerNightly } from "./version";

export function createDesktopUpdates({
	root,
	localPage,
	quit,
	cloudWaits,
	refreshMenu,
	publish,
	refresh,
	openSettings,
	showRestarting,
	hideRestarting,
	waitForPage,
}: {
	root: string;
	localPage: WebPreferences;
	quit: { source: string };
	cloudWaits: () => boolean;
	refreshMenu: () => void;
	publish: () => Promise<void>;
	refresh: () => Promise<void>;
	openSettings: (section: "this-mac") => void;
	showRestarting: (dark: boolean) => Promise<void>;
	hideRestarting: () => void;
	waitForPage: () => Promise<void>;
}) {
	const overlay: {
		/** Where the Tedix OS page’s sidebar footer is, in the view’s pixels. */
		sidebarSpot: {
			x: number;
			y: number;
			width: number;
			rail: boolean;
		} | null;
		sidebarMoving: boolean;
		/** How much room the entry’s page asked for. */
		width: number;
		height: number;
	} = {
		sidebarSpot: null,
		sidebarMoving: false,
		width: 0,
		height: 0,
	};

	/** What Settings last heard about updates, so it hears only of changes. */
	let panelUpdate = "";

	/** How the last look for updates ended: "Up to date" or why it failed. */
	let lastCheck: string | undefined;
	let lastCheckAt: number | undefined;

	/**
	 * The update entry: a small view of the app's own at the bottom left of the
	 * main window, across the Tedix OS sidebar just above the account row. It
	 * is there only while something can be applied: a newer app that is
	 * downloaded and checked, or a newer command-line tool than the app's copy
	 * in use. A click on it, or Check for Updates…, is the only thing that
	 * applies either.
	 */
	let updateButton: WebContentsView | undefined;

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
	/** A check failure is actionable only when no verified update is ready. */
	let checkFailure: string | undefined;
	/** A manual check can join a background check already in progress. */
	let updateCheck: { requestedFrom?: "menu" | "settings" } | undefined;
	/** The version this start updated to, for the one-time "Updated to …" line. */
	let updatedTo: string | undefined;
	let pageDark = nativeTheme.shouldUseDarkColors;

	/** A newer command-line tool, when `~/.local/bin/tedix` is the app's copy. */
	function cliOffer(): string | undefined {
		const { kind, offer, version } = setupState().cli;
		return kind === "included" && version ? offer : undefined;
	}

	/** The marker an older app left to tell this Mac's runners to take no new tasks. */
	const updateWaitingFile = () =>
		join(
			process.env.TEDIX_CONFIG_DIR || join(app.getPath("home"), ".tedix"),
			"app-update-waiting",
		);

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
		if (failure || fetchFailure)
			return {
				...view,
				kind: "failed",
				text: "Update failed · Try again",
				label: "Update failed. Try again",
			};
		const percent = downloadPercent();
		if (percent !== undefined && !readyVersion()) {
			const text = `Downloading update… ${percent}%`;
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
		if (!readyVersion() && !cliOffer())
			return checkFailure
				? {
						...view,
						kind: "failed",
						text: "Couldn’t check for updates",
						label: "Couldn’t check for updates. Try again",
					}
				: { ...view, kind: "hidden", text: "", label: "" };
		return {
			...view,
			kind: "ready",
			text: "Update ready",
			label: "Update Tedix",
		};
	}

	/**
	 * The Tedix OS page keeps the space above its account row free while the
	 * entry is there: the app adds the room and finds where it ended up.
	 */
	const ROOM = 48;

	let roomRule: { key: Promise<string>; zoom: number } | undefined;
	function makeRoom(on: boolean, again = false): void {
		const contents = windowState.os?.webContents;
		if (!contents || contents.isDestroyed()) return;
		const zoom = contents.getZoomFactor();
		if (!again && (on ? roomRule?.zoom === zoom : !roomRule)) return;
		const old = again ? undefined : roomRule;
		roomRule = on
			? {
					zoom,
					key: contents.insertCSS(
						`[data-sidebar="footer"] { padding-top: ${ROOM / zoom}px !important; }`,
					),
				}
			: undefined;
		void old?.key
			.then((rule) => contents.removeInsertedCSS(rule))
			.catch(() => {});
	}

	async function findSidebar(): Promise<void> {
		const contents = windowState.os?.webContents;
		if (!contents || contents.isDestroyed()) return;
		const shown = updateView().kind !== "hidden";
		makeRoom(shown);
		if (!shown) {
			overlay.sidebarSpot = null;
			return;
		}
		// The page reports CSS pixels, while the native overlay uses window coordinates.
		const zoom = contents.getZoomFactor();
		const footer = (await contents
			.executeJavaScript(
				`(() => {
				const footer = document.querySelector('[data-sidebar="sidebar"]:not([data-mobile]) [data-sidebar="footer"]');
				const box = footer?.getBoundingClientRect();
				if (!box?.width) return null;
				const style = getComputedStyle(footer);
				const left = parseFloat(style.paddingLeft) || 0;
				const right = parseFloat(style.paddingRight) || 0;
				return {
					x: box.left + left,
					y: box.top,
					width: box.width - left - right,
					rail: footer.closest('[data-sidebar="sidebar"]').getAttribute("data-state") === "collapsed",
				};
			})()`,
			)
			.catch(() => null)) as typeof overlay.sidebarSpot;
		if (contents.isDestroyed() || contents.getZoomFactor() !== zoom) return;
		const spot = footer && {
			x: Math.round(footer.x * zoom),
			y: Math.round(footer.y * zoom),
			width: Math.round(footer.width * zoom),
			rail: footer.rail,
		};
		if (JSON.stringify(spot) === JSON.stringify(overlay.sidebarSpot)) return;
		overlay.sidebarSpot = spot;
		publishUpdate();
	}

	/**
	 * The entry hides from the moment the sidebar opens or closes until it has
	 * settled, so it never sits over the page at its old place.
	 */
	let watchingSidebar = false;
	/** The page's sidebar takes 200 ms to open or close. */
	const SIDEBAR_MOVE_MS = 300;
	const SIDEBAR_CHANGE = `new Promise((resolve) => {
	const sidebar = document.querySelector('[data-sidebar="sidebar"]:not([data-mobile])');
	if (!sidebar) return resolve(false);
	// A re-render that writes the same state is not a move.
	const observer = new MutationObserver((changes) => {
		if (changes.every((change) => change.oldValue === sidebar.getAttribute("data-state"))) return;
		observer.disconnect();
		resolve(true);
	});
	observer.observe(sidebar, { attributes: true, attributeOldValue: true, attributeFilter: ["data-state"] });
	// A new page replaces the sidebar; the next watch finds the new one.
	setTimeout(() => {
		observer.disconnect();
		resolve(false);
	}, 10000);
})`;
	async function watchSidebar(): Promise<void> {
		const contents = windowState.os?.webContents;
		if (watchingSidebar || !contents || contents.isDestroyed()) return;
		if (updateView().kind === "hidden") return;
		watchingSidebar = true;
		try {
			if (
				!(await contents.executeJavaScript(SIDEBAR_CHANGE).catch(() => false))
			)
				return;
			overlay.sidebarMoving = true;
			windowState.layoutMain();
			await new Promise((resolve) => setTimeout(resolve, SIDEBAR_MOVE_MS));
			overlay.sidebarMoving = false;
			await findSidebar();
			windowState.layoutMain();
		} finally {
			watchingSidebar = false;
		}
	}

	let findingSidebar = false;
	function publishUpdate(): void {
		refreshMenu();
		const view = updateView();
		if (view.kind !== "hidden" && !overlay.sidebarSpot && !findingSidebar) {
			findingSidebar = true;
			void findSidebar().finally(() => {
				findingSidebar = false;
			});
		}
		if (`${view.kind}|${view.text}` !== panelUpdate) {
			panelUpdate = `${view.kind}|${view.text}`;
			void publish();
		}
		const contents = updateButton?.webContents;
		if (contents && !contents.isDestroyed())
			contents.send("update", updateView());
		windowState.layoutMain();
	}

	/** Logs once when the entry shows, and once when something holds it back. */
	let entryNote = "";
	function noteEntry(
		kind: UpdateView["kind"],
		text: string,
		place: UpdateView["place"],
		held: string,
	): void {
		const note =
			kind === "hidden"
				? ""
				: held
					? `held back while ${held}`
					: `shown (${kind === "working" ? text.replace(/\s*\d+%$/, "") : text}, ${place})`;
		if (note === entryNote) return;
		entryNote = note;
		if (note) log(`update: entry ${note}`);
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
		if (cliOffer()) {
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
				cliProgress().reloadedAt >= from ? " Runners restarted." : ""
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
			reportUpdateResult(`${failure} Use the Tedix menu to try again.`, true);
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
				const page = windowState.os?.webContents.getURL();
				const before = quit.source;
				rememberUpdate({
					version: target,
					reason: "Tedix reopened without installing this version. Try again.",
				});
				try {
					noteUpdateClick(page && isOsPage(page) ? page : undefined, pageDark);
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

	/** The question window that is open now, and how it answers. */
	let question:
		| {
				window: BrowserWindow;
				view: QuestionView;
				settle: (answer: Electron.MessageBoxReturnValue) => void;
		  }
		| undefined;

	/**
	 * Asks in the app's own small window (question.html) rather than a native
	 * dialog: macOS stacks a native dialog's buttons when it has little text and
	 * opens it on any screen. This one keeps the buttons in a row and opens
	 * centred on the screen the Tedix window is on. Every button is a real,
	 * reachable button, and closing the window answers `cancelId`.
	 */
	/** Settles once the last answered question's window is gone. */
	let questionClosing: Promise<void> = Promise.resolve();

	async function ask(
		options: Electron.MessageBoxOptions,
	): Promise<Electron.MessageBoxReturnValue> {
		await app.whenReady();
		question?.window.close();
		const view: QuestionView = {
			message: options.message,
			detail: options.detail ?? "",
			buttons: options.buttons?.length ? options.buttons : ["OK"],
			defaultId: options.defaultId ?? 0,
			cancelId:
				options.cancelId ?? Math.max((options.buttons?.length ?? 1) - 1, 0),
			checkboxLabel: options.checkboxLabel,
			checkboxChecked: options.checkboxChecked,
		};
		const width = 420;
		const anchor =
			windowState.mainWindow &&
			!windowState.mainWindow.isDestroyed() &&
			windowState.mainWindow.isVisible()
				? windowState.mainWindow.getBounds()
				: undefined;
		const area = (
			anchor
				? screen.getDisplayMatching(anchor)
				: screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
		).workArea;
		const window = new BrowserWindow({
			width,
			height: 200,
			useContentSize: true,
			x: Math.round(area.x + (area.width - width) / 2),
			y: Math.round(area.y + area.height * 0.25),
			show: false,
			frame: false,
			title: options.message,
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			alwaysOnTop: true,
			backgroundColor: windowColour(),
			webPreferences: localPage,
		});
		window.setMenuBarVisibility(false);
		window.webContents.on("will-navigate", (event) => event.preventDefault());
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		return new Promise((resolve) => {
			let answered = false;
			const settle = (answer: Electron.MessageBoxReturnValue) => {
				if (answered) return;
				answered = true;
				if (question?.window === window) question = undefined;
				resolve(answer);
				if (!window.isDestroyed()) {
					questionClosing = new Promise((closed) =>
						window.once("closed", () => closed()),
					);
					window.close();
				}
			};
			question = { window, view, settle };
			window.on("closed", () =>
				settle({
					response: view.cancelId,
					checkboxChecked: view.checkboxChecked === true,
				}),
			);
			void window.loadFile(join(root, "question.html"));
			// The page sizes and shows the window; if it never does, show it
			// anyway, so a question can never wait unseen.
			setTimeout(() => {
				if (answered || window.isDestroyed() || window.isVisible()) return;
				log("question: shown before its page reported a size");
				app.focus({ steal: true });
				window.show();
				window.focus();
			}, 3000);
		});
	}

	/** Apply a ready update or retry the failed step. */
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
						throw new Error("Tasks on this Mac did not start again.");
					reportUpdateResult("Tasks run again.");
				});
			if (!readyVersion() && !cliOffer()) return checkForUpdates(true);
		}
		// No question: the person chose to update, and running tasks keep going
		// (their runner restarts on the new version when the task ends).
		if (readyVersion() || cliOffer()) return updateNow();
	}

	/** Downloads and checks the found app in the background. */
	async function download(found: FoundUpdate): Promise<boolean> {
		fetchFailure = undefined;
		try {
			// The menus and the entry show how far it is, about ten times a second.
			await downloadUpdate(found, publishUpdate);
			publishUpdate();
			return true;
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			log(`update: download failed (${reason})`);
			fetchFailure = `The update did not download: ${reason}`;
			publishUpdate();
			return false;
		}
	}

	/**
	 * Looks for a newer app and command-line tool and downloads a newer app in
	 * the background; it applies nothing. A newer version only brings up the
	 * "Update ready" entry. `asked`: the person chose Check for Updates…, so it
	 * updates like a click on the entry, or says Tedix is up to date.
	 */
	async function checkForUpdates(
		asked: boolean,
		inSettings = false,
	): Promise<void> {
		if (applying || updateCheck?.requestedFrom || (!asked && cloudWaits()))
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
		let checkProblem: string | undefined;
		let fetched = Promise.resolve(true);
		try {
			let found: FoundUpdate | undefined;
			try {
				const result = await findUpdate();
				if (result.kind === "unavailable") unavailable = result.reason;
				if (!applying && !windowState.quitting) {
					found = result.kind === "found" ? result.update : undefined;
					discardOutdatedUpdate(found);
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
		if (check.requestedFrom !== "menu" || windowState.quitting)
			return void publish();
		if (!failed && (readyVersion() || cliOffer())) {
			fetchFailure = undefined;
			return applyUpdate();
		}
		if (failed && (readyVersion() || cliOffer()) && !fetchFailure) {
			openSettings("this-mac");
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
		openSettings("this-mac");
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

	function restoreSidebarRoom(): void {
		if (roomRule) makeRoom(true, true);
	}

	function checkOnFocus(): void {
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
				if (checkFailure && !cliOffer()) {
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
		// Only the update entry's own page may ask for an update.
		const fromUpdateButton = (event: { sender: Electron.WebContents }) =>
			event.sender === updateButton?.webContents;
		ipcMain.handle("update-apply", (event) => {
			if (!fromUpdateButton(event)) throw new Error("Not allowed");
			void applyUpdate();
		});
		ipcMain.handle("update-size", (event, width: unknown, height: unknown) => {
			if (!fromUpdateButton(event)) throw new Error("Not allowed");
			overlay.width = Math.max(0, Math.min(Number(width) || 0, 440));
			overlay.height = Math.max(0, Math.min(Number(height) || 0, 320));
			windowState.layoutMain();
		});
		ipcMain.on("update-ready", (event) => {
			if (fromUpdateButton(event)) publishUpdate();
		});
		// Only the question window may answer the question.
		const fromQuestion = (event: { sender: Electron.WebContents }) =>
			event.sender === question?.window.webContents;
		ipcMain.on("question-ready", (event) => {
			if (fromQuestion(event)) event.sender.send("question", question?.view);
		});
		ipcMain.handle("question-size", (event, height: number) => {
			if (!fromQuestion(event) || !question) throw new Error("Not allowed");
			const { window } = question;
			window.setContentSize(
				420,
				Math.max(72, Math.min(Number(height) || 0, 640)),
			);
			app.focus({ steal: true });
			window.show();
			window.focus();
		});
		ipcMain.handle(
			"question-answer",
			(event, response: number, checked: boolean) => {
				if (!fromQuestion(event) || !question) throw new Error("Not allowed");
				const { view, settle } = question;
				settle({
					response:
						Number.isInteger(response) &&
						response >= 0 &&
						response < view.buttons.length
							? response
							: view.cancelId,
					checkboxChecked: checked === true,
				});
			},
		);
	}

	/**
	 * The app and the command-line tool have their own releases. By itself
	 * the app at most asks, downloads a newer app and reads which
	 * command-line tool is published; applying either takes a click.
	 */
	function scheduleUpdateChecks(): void {
		setTimeout(() => void checkForUpdates(false), 10_000);
		setInterval(() => void checkForUpdates(false), 60 * 60_000);
	}

	return {
		applyUpdate,
		ask,
		checkForUpdates,
		checkOnFocus,
		cliOffer,
		findSidebar,
		finishClickedUpdate,
		noteEntry,
		overlay,
		publishUpdate,
		registerUpdateHandlers,
		restoreSidebarRoom,
		scheduleUpdateChecks,
		updateView,
		updateWaitingFile,
		watchSidebar,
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
			return question;
		},
		get questionClosing() {
			return questionClosing;
		},
		setUpdateButton(button: WebContentsView) {
			updateButton = button;
		},
		setPageDark(dark: boolean) {
			pageDark = dark;
		},
		recordPanelUpdate(update: UpdateView) {
			panelUpdate = `${update.kind}|${update.text}`;
		},
	};
}
