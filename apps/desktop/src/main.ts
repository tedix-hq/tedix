import { isBrowserGuest } from "./browser-surface";
import { startDesktopBrowser } from "./desktop-browser";
import { join } from "node:path";
import { app, BrowserWindow, dialog, powerMonitor } from "electron";
import { userDataFolder } from "./app-folders";
import { desktopName, desktopProtocol, isolatedDesktop } from "./channel";
import { onCliChange, takeUpdateClick } from "./cli";
import { createGetHelp } from "./desktop-help";
import { createDesktopInputBar } from "./desktop-input-bar";
import { registerDesktopIpc } from "./desktop-ipc";
import { createDesktopMenu } from "./desktop-menu";
import { applyAppearance, createDesktopPanel } from "./desktop-panel";
import { quit, quitFrom, registerQuitHandlers } from "./desktop-quit";
import { createDesktopRunners } from "./desktop-runners";
import { createDesktopSignIn } from "./desktop-sign-in";
import { createDesktopUpdates } from "./desktop-updates";
import { fromLocalPage, localPagePreferences } from "./desktop-window-preload";
import { windowState } from "./desktop-window-state";
import { createDesktopWindows } from "./desktop-windows";
import {
	openLocalPage,
	openLocalTedix,
	reopenLocalPage,
	showLocalUpdate,
} from "./local-mode";
import {
	bundledLocalAvailable,
	bundledLocalStarting,
	removeOldRuntimes,
} from "./local-service";
import { log } from "./log";
import { settleMacNotifications } from "./mac-notifications";
import { createMacAssist } from "./mac-assist";
import { macTour } from "./mac-tour";
import { isOsPage } from "./navigation";
import {
	placesWindows,
	refuseWithoutSandbox,
	restartUnderX11,
	withoutSandbox,
} from "./platform";
import { onRunnersChange, whileStarting } from "./runner-state";
import { onSetupChange, settings } from "./setup-runtime";
import { type AppSignIn, refreshSetup } from "./setup-state";
import { resumeTaskEnrollments } from "./setup-tasks";
import { lastLine, run } from "./shell";

restartUnderX11();

// The copy run from source keeps its own name and data folder and leaves the
// `tedix://` link type to the installed app, so the two never share a session
// or take each other's sign-in links. All of the app's data, logs included,
// lives in ~/Library/Application Support/Tedix; the copy from source uses its
// dev/ folder.
const appFolders = {
	appData: app.getPath("appData"),
	packaged: app.isPackaged,
};
const profile = isolatedDesktop
	? join(appFolders.appData, desktopName)
	: userDataFolder(appFolders);
app.setName(app.isPackaged ? desktopName : "Tedix Dev");
app.setPath("userData", profile);
app.setAppLogsPath(join(profile, "logs"));

/** The app folder: this package in dev, the packed app otherwise. */
const root = app.getAppPath();
if (process.platform === "linux") {
	const icon = join(root, "assets", "icon.png");
	app.on("browser-window-created", (_event, window) => window.setIcon(icon));
}
const localPage = localPagePreferences(root);

let routingLaunch = false;

/**
 * True when macOS opened the app as the person logged in. macOS no longer
 * says so itself, so this goes by the Dock, which starts with the session:
 * with Open at Login on, a start in the Dock's first two minutes is the
 * one macOS made.
 */
async function openedAtLogin(): Promise<boolean> {
	if (process.platform !== "darwin" || !app.isPackaged) return false;
	if (!app.getLoginItemSettings().openAtLogin) return false;
	const dock = lastLine(
		(
			await run("/usr/bin/pgrep", [
				"-n",
				"-x",
				"-u",
				String(process.getuid?.()),
				"Dock",
			])
		).output,
	);
	if (!/^\d+$/.test(dock)) return false;
	const age = lastLine(
		(await run("/bin/ps", ["-o", "etime=", "-p", dock])).output,
	).trim();
	return /^0[01]:\d\d$/.test(age);
}

const appLink = (args: string[]) =>
	args.find((arg) => arg.startsWith(`${desktopProtocol}://`));

/** Reopening the running app follows the same choice as launching it. */
function reopenTedix(): void {
	if (routingLaunch) return;
	if (desktopSignIn.appSignIn.state === "in") return showMain();
	if (windowState.setupWindow && !windowState.setupWindow.isDestroyed())
		return windowState.setupWindow.show();
	if (windowState.localChosen) return openLocalTedix();
	if (onThisMacOnly() && bundledLocalAvailable()) {
		windowState.localChosen = true;
		return openLocalTedix([], backToSetup, "workspace");
	}
	if (
		cloudWaits() ||
		(desktopSignIn.appSignIn.state === "out" &&
			!windowState.mainWindow?.isVisible())
	)
		return openSetup();
	showMain();
}

// The parts below call each other only once the app runs, so each takes the
// parts made after it as functions.
const desktopUpdates = createDesktopUpdates({
	root,
	localPage,
	quit,
	cloudWaits: (): boolean => cloudWaits(),
	refreshMenu: (): void => refreshMenu(),
	showLocalUpdate: (view): void =>
		showLocalUpdate(view, () => void desktopUpdates.applyUpdate()),
	publish: (): Promise<void> => panel.publish(),
	refresh: (): Promise<void> => panel.refresh(),
	openSettings: (section): void => openSettings(section),
	showRestarting: (dark): Promise<void> => showRestarting(dark),
	hideRestarting: (): void => hideRestarting(),
	waitForPage: (): Promise<void> => pageBack,
	pageToReopen: () => {
		if (cloudWaits()) return openLocalPage();
		const page = windowState.os?.webContents.getURL();
		return page && isOsPage(page) ? page : undefined;
	},
});

const {
	backToSetup,
	cloudWaits,
	createMainWindow,
	firstRun,
	hideRestarting,
	showRestarting,
	pageBack,
	showLaunchWindow,
	showMain,
	onThisMacOnly,
	openSettings,
	closeSettings,
	openSetup,
	openOsPage,
	zoomItems,
} = createDesktopWindows({
	openMacVoice: () => macAssist.open(),
	root,
	localPage,
	getAppSignIn: (): AppSignIn => desktopSignIn.appSignIn,
	getInputBar: () => inputBar.window,
	getQuestionWindow: () => desktopUpdates.question?.window,
	clearTrayCount: (): void => clearTrayCount(),
	readAppSignIn: (): Promise<void> => readAppSignIn(),
	openAppLink: (link): void => openAppLink(link),
	taskPageOpened: (url): void => panel.taskPageOpened(url),
	signIn: (): Promise<void> => signIn(),
	refresh: (): Promise<void> => panel.refresh(),
	refreshSetupAndResume: (): Promise<void> => runners.refreshSetupAndResume(),
	updates: desktopUpdates,
});

const desktopSignIn = createDesktopSignIn({
	clearTrayCount: (): void => clearTrayCount(),
	setMenu: (): void => setMenu(),
	showMain,
	closeSettings,
	checkThisMac: (): void => checkThisMac(),
	refreshSetupAndResume: (): Promise<void> => runners.refreshSetupAndResume(),
	openSetup,
	openSettings,
	closeMacSharing: () => macAssist.close("signed out or switched account"),
});
const { openAppLink, readAppSignIn, signIn } = desktopSignIn;

const inputBar = createDesktopInputBar({ root, localPage, showMain });
const panel = createDesktopPanel({
	cloudWaits,
	openAppLink,
	openOsPage,
	updates: desktopUpdates,
	menu: () => desktopMenu,
	getNewChatShortcut: () => inputBar.newChatShortcut,
});
const runners = createDesktopRunners({ panel, ask: desktopUpdates.ask });
const getHelp = createGetHelp({
	panel,
	getAppSignIn: () => desktopSignIn.appSignIn,
	showMain,
	closeSettings,
});

const macAssist = createMacAssist(
	root,
	(draft) => inputBar.newChat(draft, true),
	() => {
		if (windowState.localChosen || onThisMacOnly()) return "local";
		const view = windowState.os?.webContents;
		const user = desktopSignIn.appSignIn;
		// The launcher can open On This Mac without going through Welcome.
		const local = windowState.localWindow;
		if (user.state !== "in" && local && !local.isDestroyed()) return "local";
		if (user.state !== "in" || !view || view.isDestroyed()) return "signed-out";
		return { session: view.session, page: view.getURL(), email: user.email };
	},
	(destination) => (destination === "setup" ? openSetup() : reopenTedix()),
	(path, organization) => openOsPage(path, organization),
	undefined,
	(): Electron.Rectangle | undefined => desktopMenu.trayBounds(),
);
const desktopMenu = createDesktopMenu({
	root,
	getStatus: () => panel.status,
	getAppSignIn: () => desktopSignIn.appSignIn,
	openInputBar: inputBar.openInputBar,
	openMacVoice: () => macAssist.open(),
	openSettings,
	openSetup,
	reopenTedix,
	openOsPage,
	getHelp,
	pauseAsked: runners.pauseAsked,
	pauseMachineTools: runners.pauseMachineTools,
	restartRunners: runners.restartRunners,
	restartState: runners.restartState,
	registerNewChatHotkey: inputBar.registerNewChatHotkey,
	quitFrom,
	zoomItems,
	updates: desktopUpdates,
});
const {
	checkThisMac,
	clearTrayCount,
	createTray,
	refreshMenu,
	refreshTrayCount,
	setDockMenu,
	setMenu,
} = desktopMenu;

if (withoutSandbox()) void refuseWithoutSandbox();
else if (!app.requestSingleInstanceLock()) app.quit();
else {
	if (app.isPackaged) app.setAsDefaultProtocolClient(desktopProtocol);
	// macOS hands a clicked link over here; other systems pass it as an argument.
	app.on("open-url", (event, url) => {
		event.preventDefault();
		openAppLink(url);
	});
	openAppLink(appLink(process.argv));
	// A page's "leave this page?" guard (an unsent draft, say). Electron
	// shows nothing and cancels the reload or quit silently, so Reload in
	// Tedix OS did nothing. A browser asks; so does the app. Quitting never
	// waits on it: that would leave the app running without runners.
	app.on("web-contents-created", (_event, contents) => {
		contents.on("will-prevent-unload", (event) => {
			if (windowState.quitting || isBrowserGuest(contents))
				return event.preventDefault();
			const options = {
				type: "question" as const,
				message: "Leave this page?",
				detail: "Changes you made may not be saved.",
				buttons: ["Leave", "Stay"],
				defaultId: 0,
				cancelId: 1,
			};
			const owner =
				BrowserWindow.fromWebContents(contents) ?? windowState.mainWindow;
			// A modal box on a window nobody sees blocks the menus, Quit
			// included, until it is answered: then the page just leaves.
			if (!owner || owner.isDestroyed() || !owner.isVisible()) {
				log("page: left a page that asked to stay, with no window shown");
				return event.preventDefault();
			}
			const answer = dialog.showMessageBoxSync(owner, options);
			if (answer === 0) event.preventDefault();
		});
	});
	void app.whenReady().then(async () => {
		macAssist.install(macTour(root));
		if (placesWindows())
			startDesktopBrowser(windowState, log, {
				enableAgentSocket: app.isPackaged,
			});
		log(`start: version ${app.getVersion()}`);
		applyAppearance(settings().appearance ?? "system");
		const localLaunch = process.argv.some(
			(arg) =>
				arg === "--local-model" ||
				arg === "--local" ||
				arg.startsWith("--local="),
		);
		// Read and deleted before anything else: only a start that follows a
		// click on the update button may replace the command-line tool.
		const clicked = takeUpdateClick();
		// An update click authorizes finishing the update, not opening Tedix OS.
		windowState.restoring = cloudWaits() ? undefined : clicked;
		if (cloudWaits()) reopenLocalPage(clicked?.page);
		setMenu();
		setDockMenu();

		// Opened at login, Tedix starts in the menu bar without a window.
		const atLogin = !clicked && (await openedAtLogin());
		const first = firstRun();
		settleMacNotifications(first);
		createMainWindow();
		// Another app takes the front while Tedix is closed for the swap. macOS
		// makes a starting app active and takes that back a moment later, which
		// also undoes a window shown before then, so ask at that moment.
		if (clicked && process.platform === "darwin") {
			const toFront = () => app.focus({ steal: true });
			app.once("did-resign-active", toFront);
			setTimeout(() => app.off("did-resign-active", toFront), 1000);
		}
		if (!isolatedDesktop)
			setTimeout(() => {
				if (!bundledLocalStarting()) void removeOldRuntimes().catch(() => {});
			}, 60_000);
		if (localLaunch) openLocalTedix(process.argv);
		else if (!atLogin && !clicked && macAssist.resumeTour())
			log("start: resumed Control Mac permissions");
		else if (first) {
			log("start: first run; the setup opens first");
			openSetup();
		} else if (atLogin) app.dock?.hide();
		else if (onThisMacOnly()) reopenTedix();
		else {
			routingLaunch = true;
			void showLaunchWindow().finally(() => {
				routingLaunch = false;
			});
		}
		createTray();
		openAppLink(desktopSignIn.startLink);

		registerDesktopIpc({
			root,
			panel,
			runners,
			inputBar,
			macVoice: macAssist,
			windows: {
				backToSetup,
				closeSettings,
				fromLocalPage,
				openOsPage,
				openSetup,
				showMain,
			},
			updates: desktopUpdates,
			signIn,
			getHelp,
			clearTrayCount,
		});
		desktopUpdates.registerUpdateHandlers();

		app.on("second-instance", (_event, args) => {
			// `open -na Tedix.app --args --local`: the Local Tedix window of this app.
			if (args.some((arg) => arg.startsWith("--local")))
				return openLocalTedix(args);
			const link = appLink(args);
			if (link) openAppLink(link);
			else reopenTedix();
		});
		// Tedix stays in the menu bar with no window open; only Quit ends it.
		app.on("window-all-closed", () => {});
		app.on("activate", reopenTedix);
		powerMonitor.on("on-battery", () => void panel.publish());
		powerMonitor.on("on-ac", () => void panel.publish());
		registerQuitHandlers({
			activeRuns: () => panel.status?.activeRuns ?? 0,
			updates: desktopUpdates,
		});
		const refreshPanel = () =>
			void panel.refresh().catch((error: unknown) => {
				log(`could not refresh desktop state: ${String(error)}`);
			});
		onRunnersChange(() => {
			// The menu bar icon does not wait for the slower status reads.
			refreshMenu();
			refreshPanel();
		});
		setInterval(() => {
			refreshPanel();
			void refreshTrayCount();
			// While a browser sign-in is waiting, notice when it ends.
			if (desktopSignIn.appSignIn.waiting) void readAppSignIn();
		}, 5000);
		const refreshBackground = () => refreshSetup(false, cloudWaits());
		setInterval(refreshBackground, 25_000);
		powerMonitor.on("resume", refreshBackground);
		onSetupChange(() => void panel.publish());
		onCliChange(() => void refreshBackground().then(() => panel.refresh()));
		const startThisMac = async () => {
			await refreshSetup(true, cloudWaits());
			// The second half of the click that restarted the app. It runs
			// before the runners start, so they start on the new tool.
			if (clicked) await desktopUpdates.finishClickedUpdate(clicked);
			if (!isolatedDesktop) await runners.takeOverRunners();
		};
		void (isolatedDesktop ? startThisMac() : whileStarting(startThisMac)).then(
			async () => {
				if (!cloudWaits())
					await resumeTaskEnrollments(runners.startTaskRunners);
			},
		);
		desktopUpdates.scheduleUpdateChecks();
		void panel.refresh();
	});
}
