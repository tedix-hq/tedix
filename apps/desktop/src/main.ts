import { createDesktopMenu } from "./desktop-menu";
import { createDesktopSignIn } from "./desktop-sign-in";
import { createDesktopUpdates } from "./desktop-updates";
import {
	createDesktopWindows,
	osOrigin,
	tell,
	windowState,
} from "./desktop-windows";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLocalTedix } from "./local-mode";
import { scanLocalModels } from "./local-model-scan";
import {
	bundledLocalAvailable,
	removeOldRuntimes,
	startBundledLocal,
} from "./local-service";
import {
	configureLocalClaude,
	localClaudeConnection,
	prepareLocalAgentGateway,
} from "./local-agent";
import { openLocalModelChat } from "./local-model-window";
import { setMachineToolsPaused } from "./machine-tools-activity";
import { configDir } from "./shell";
import {
	app,
	BrowserWindow,
	clipboard,
	dialog,
	globalShortcut,
	ipcMain,
	Menu,
	nativeTheme,
	Notification,
	powerMonitor,
	screen,
	shell,
} from "electron";
import type {
	Appearance,
	PanelAction,
	PanelLink,
	PanelState,
	RunnerField,
} from "./api";
import {
	goBackCli,
	onCliChange,
	restartSupervisor,
	takeUpdateClick,
} from "./cli";
import { log } from "./log";
import { readHotkeyPrefs, registerHotkey } from "./hotkey";
import {
	onRunnersChange,
	pauseRunners,
	removeLoginService,
	runnersPaused,
	runnersProblem,
	runnersRunning,
	startRunners,
	stopRunners,
} from "./runners";
import { startExitGuard } from "./quit-guard";
import { readRunners, setRunnerField } from "./runners-file";
import { loginRecoveryState } from "./setup-login-recovery";
import { onSetupChange, saveSettings, settings } from "./setup-runtime";
import {
	type AppSignIn,
	refreshSetup,
	resumeTaskEnrollments,
	type SetupAction,
	setupAction,
	setupState,
} from "./setup";
import { desktopAppPath } from "./harness-target";
import { t3DownloadUrl } from "./t3-target";
import {
	pluginAccounts,
	preferredAccount,
	saveAccount,
} from "./plugin-account";
import { lastLine, run } from "./shell";
import { loadStatus, type Status, summary } from "./status";
import {
	taskNoticeLink,
	TaskNotifier,
	taskNoticeText,
} from "./task-notifications";
import { linkThisMac } from "./machine-link";
import { isOsHost } from "./navigation";
import { installAdvice, readyVersion, restartToUpdate } from "./update";
import { desktopName, desktopProtocol, isolatedDesktop } from "./channel";
import { moveAppFolders, userDataFolder } from "./app-folders";

// The copy run from source keeps its own name and data folder and leaves the
// `tedix://` link type to the installed app, so the two never share a session
// or take each other's sign-in links. All of the app's data, logs included,
// lives in ~/Library/Application Support/Tedix; the copy from source uses its
// dev/ folder. Folders of earlier versions move there before the profile opens.
const appFolders = {
	appData: app.getPath("appData"),
	home: app.getPath("home"),
	packaged: app.isPackaged,
};
const folderMoves = isolatedDesktop ? [] : moveAppFolders(appFolders);
const profile = isolatedDesktop
	? join(appFolders.appData, desktopName)
	: userDataFolder(appFolders);
app.setName(app.isPackaged ? desktopName : "Tedix Dev");
app.setPath("userData", profile);
app.setAppLogsPath(join(profile, "logs"));
for (const line of folderMoves) log(line);

const APP_LINKS = {
	"claude-app": "claude",
	"chatgpt-app": "chatgpt",
	"t3-app": "t3",
	"cursor-app": "cursor",
	"antigravity-app": "antigravity",
	"devin-app": "devin",
	"opencode-app": "opencode",
} as const;
const PANEL_LINKS: Record<
	Exclude<PanelLink, keyof typeof APP_LINKS | "install-t3">,
	string
> = {
	"chatgpt-plugins": "https://chatgpt.com/plugins",
	"install-chatgpt": "https://chatgpt.com/download/",
	"install-claude": "https://claude.com/download",
	"install-opencode": "https://opencode.ai",
	"claude-connectors": "https://claude.ai/customize/connectors",
	// Claude's own add-custom-connector dialog, filled in for Tedix.
	"connect-claude":
		"https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Tedix&connectorUrl=https%3A%2F%2Fconnect.mcp.tedix.dev%2Fmcp",
	"install-cursor": "https://cursor.com/download",
	"install-devin": "https://docs.devin.ai/cli",
};
/** The app folder: this package in dev, the packed app otherwise. */
const root = app.getAppPath();
const RUNNER_FIELDS: RunnerField[] = [
	"enabled",
	"machineName",
	"machineWriteMode",
];
/** The app's own pages get the preload; the Tedix OS page never does. */
const localPage = {
	preload: join(root, "out/preload.cjs"),
	contextIsolation: true,
	nodeIntegration: false,
	sandbox: true,
};

let routingLaunch = false;
let status: Status | undefined;
let lastOutput = "";
let helpNote = "";
let busy = false;

let localClaudeWorking: string | undefined;
let localClaudeError: string | undefined;
async function state(): Promise<PanelState> {
	status ??= await loadStatus(cloudWaits());
	const update = updateView();
	desktopUpdates.recordPanelUpdate(update);
	const localWorkspace = bundledLocalAvailable();
	return {
		status,
		setup: setupState(),
		summary: summary(status),
		lastOutput,
		helpNote,
		busy,
		openAtLogin: app.isPackaged
			? app.getLoginItemSettings().openAtLogin
			: undefined,
		taskNotifications: settings().taskNotifications !== false,
		app: {
			version: app.getVersion(),
			installAdvice: installAdvice(),
			paused: runnersPaused(),
			onBattery: powerMonitor.isOnBatteryPower(),
			running: runnersRunning(),
			problem: runnersProblem(),
			updateReady: readyVersion(),
			cliOffer: cliOffer(),
			checked: desktopUpdates.lastCheck,
			checkedAt: desktopUpdates.lastCheckAt,
			updateFailure: desktopUpdates.failure ?? desktopUpdates.fetchFailure,
			update: { kind: update.kind, text: update.text },
			appearance: settings().appearance ?? "system",
			localWorkspace,
			localClaude: localWorkspace
				? {
						connection: await localClaudeConnection(),
						working: localClaudeWorking,
						error: localClaudeError,
					}
				: undefined,
			localModels: localWorkspace ? await scanLocalModels() : [],
		},
	};
}

async function publish(): Promise<void> {
	refreshMenu();
	const current = await state();
	for (const contents of [
		windowState.settingsView?.webContents,
		windowState.setupWindow?.webContents,
		windowState.loginBanner?.webContents,
	])
		if (contents && !contents.isDestroyed()) contents.send("state", current);
	const { needsSignIn } = loginRecoveryState();
	if (needsSignIn !== desktopMenu.loginBadge) {
		desktopMenu.loginBadge = needsSignIn;
		clearTrayCount();
		if (needsSignIn && Notification.isSupported()) {
			const notification = new Notification({
				title: "Sign in again to Tedix",
				body: "Tedix can’t run tasks until you sign in again.",
			});
			notification.on("click", checkThisMac);
			notification.show();
		}
	}
	windowState.layoutMain();
	publishUpdate();
}

const taskNotifier = new TaskNotifier();
/** Shown notices, kept so macOS can still deliver their click. */
const taskNotices = new Set<Notification>();

/**
 * Tells the person when a task this app saw running on this Mac ends. Runs
 * still end quietly while the switch is off or a Tedix window has focus.
 */
function noticeTaskEnds(current: Status): void {
	const notices = taskNotifier.observe(current.activeTasks);
	if (
		!notices.length ||
		settings().taskNotifications === false ||
		!Notification.isSupported() ||
		BrowserWindow.getFocusedWindow()
	)
		return;
	for (const notice of notices) {
		log(`task notice: ${notice.itemId} ${notice.end}`);
		const notification = new Notification(taskNoticeText(notice));
		taskNotices.add(notification);
		notification.on("click", async () => {
			taskNotices.delete(notification);
			const link = await taskNoticeLink(notice, desktopProtocol);
			if (link) openAppLink(link);
			else
				void tell(
					"Could not open the task",
					"Tedix could not find the task’s organization. Check your sign-in in Settings and open the task from Work.",
				);
		});
		notification.on("close", () => taskNotices.delete(notification));
		notification.show();
	}
}

/** Writes or removes the file the machine-tools process checks on every call. */
async function pauseMachineTools(paused: boolean): Promise<void> {
	try {
		setMachineToolsPaused(configDir(), paused);
		log(`machine tools: ${paused ? "paused" : "resumed"}`);
	} catch (error) {
		lastOutput = error instanceof Error ? error.message : String(error);
		log(`machine tools: pause not saved: ${lastOutput}`);
	}
	await refresh();
}

async function refresh(): Promise<void> {
	status = await loadStatus(cloudWaits());
	noticeTaskEnds(status);
	await publish();
}

/** Runs one command and shows its last output line; the app does not act on the result. */
async function command(file: string, args: string[], done: string) {
	busy = true;
	lastOutput = "Running…";
	await publish();
	const result = await run(file, args);
	busy = false;
	lastOutput =
		lastLine(result.output) || (result.ok ? done : "The command failed");
	await refresh();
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
	if (asked && !(await agreeToStop("Restart", status?.activeRuns ?? 0))) return;
	if (process.platform === "darwin") {
		busy = true;
		lastOutput = "Running…";
		await publish();
		const result = await restartSupervisor();
		busy = false;
		lastOutput = result.ok
			? "Runners restarted"
			: lastLine(result.output) || "The runners did not start";
		return refresh();
	}
	lastOutput = "Restart `tedix supervise` yourself on this system";
	await publish();
}

async function startTaskRunners(): Promise<void> {
	matchOpenAtLogin();
	await startRunnersIfStopped();
}

async function refreshSetupAndResume(): Promise<void> {
	await refreshSetup(true);
	await resumeTaskEnrollments(startTaskRunners);
}

async function saveClaudePlugin(window: BrowserWindow): Promise<void> {
	const filename = "Tedix-Claude.zip";
	try {
		const bytes = readFileSync(join(root, "out", filename));
		const choice = await dialog.showSaveDialog(window, {
			title: "Save the Tedix plugin for Claude",
			defaultPath: join(app.getPath("downloads"), filename),
			filters: [{ name: "Plugin ZIP", extensions: ["zip"] }],
		});
		if (choice.canceled || !choice.filePath) return;
		writeFileSync(choice.filePath, bytes);
	} catch (error) {
		await dialog.showMessageBox(window, {
			type: "warning",
			message: "Could not save the Claude plugin",
			detail: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Pauses the runners; asks first when that stops running tasks. */
async function pauseAsked(): Promise<void> {
	if (!(await agreeToStop("Pause", status?.activeRuns ?? 0))) return;
	await pauseRunners();
	await refresh();
}

/**
 * Restarts one runner: its process ends and the supervisor starts it again
 * by itself. The other runners and their tasks keep running.
 */
async function restartRunner(index: number): Promise<void> {
	if (isolatedDesktop) return;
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
		lastOutput = "";
	} catch (error) {
		lastOutput = `Could not restart ${runner.executor}: ${error instanceof Error ? error.message : String(error)}`;
	}
	await refresh();
}

/** The runners start when none run, unless the person paused them. */
async function startRunnersIfStopped(): Promise<void> {
	if (runnersPaused() || runnersRunning()) return;
	const result = await startRunners();
	if (!result.ok) log(`runners: not started (${lastLine(result.output)})`);
}

function applyAppearance(mode: Appearance): void {
	nativeTheme.themeSource = mode;
}

/**
 * Who asked the app to quit, for the log. Without one of the app's own Quit
 * items or a TERM signal, it was the Dock, an update, or macOS itself.
 */
const quit = { source: "the Dock or macOS" };
function quitFrom(source: string): void {
	quit.source = source;
	app.quit();
}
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
		app.exit(0);
	}, 5000);
}
/** Set once the person agreed to stop running tasks by quitting. */
let quitAgreed = false;

/**
 * A quit by hand while tasks run asks first, so a stray Cmd+Q does not stop
 * the work on this Mac. Updates and TERM signals quit without asking.
 */
async function askToQuit(): Promise<void> {
	// Quit again while the question is open: the person means it.
	if (quitAsking) {
		log("quit: asked again while the question was open; quitting");
		quitAgreed = true;
		desktopUpdates.question?.settle({ response: 1, checkboxChecked: false });
		return;
	}
	const runs = status?.activeRuns ?? 0;
	log(`quit: asking first, ${runs} running`);
	quitAsking = true;
	const { response } = await ask({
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
let quitAsking = false;
/** A downloaded update is being put in place as the app quits. */
let installingOnQuit = false;

/** The system-wide shortcut for New Chat; its choice is saved in `hotkey.json` beside `window.json`. */
function registerNewChatHotkey(): void {
	let raw: string | undefined;
	try {
		raw = readFileSync(join(app.getPath("userData"), "hotkey.json"), "utf8");
	} catch {}
	const used = registerHotkey(
		readHotkeyPrefs(raw),
		(accelerator, handler) => globalShortcut.register(accelerator, handler),
		() => openInputBar(),
	);
	log(used ? `hotkey: ${used}` : "hotkey: not registered");
}

/**
 * The input bar: a small field near the top of the screen, like Spotlight.
 * What is typed there starts a new chat in the Tedix window.
 */
let inputBar: BrowserWindow | undefined;
/** When the bar last hid because it lost focus, so the icon's click does not reopen it. */
let inputBarBlurredAt = 0;
/** When the bar was last shown, to tell a real loss of focus from the one macOS causes as it appears. */
let inputBarShownAt = 0;

function placeInputBar(window: BrowserWindow): void {
	const { workArea } = screen.getDisplayNearestPoint(
		screen.getCursorScreenPoint(),
	);
	const { width } = window.getBounds();
	window.setPosition(
		workArea.x + Math.round((workArea.width - width) / 2),
		workArea.y + Math.round(workArea.height * 0.2),
	);
}

/**
 * Shows the input bar, or hides it when it is showing. `prepare` only
 * creates it, hidden, as the app starts, so the first click shows it at
 * once instead of after its page has loaded.
 */
function openInputBar(prepare = false): void {
	const existing = inputBar && !inputBar.isDestroyed() ? inputBar : undefined;
	if (prepare && existing) return;
	if (existing?.isVisible()) return existing.hide();
	if (existing && Date.now() - inputBarBlurredAt < 300) return;
	const show = (window: BrowserWindow) => {
		placeInputBar(window);
		inputBarShownAt = Date.now();
		app.focus({ steal: true });
		window.show();
		window.focus();
	};
	if (existing) return show(existing);
	const window = new BrowserWindow({
		width: 640,
		height: 60,
		show: false,
		frame: false,
		transparent: true,
		resizable: false,
		movable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		skipTaskbar: true,
		alwaysOnTop: true,
		title: "New chat",
		webPreferences: localPage,
	});
	inputBar = window;
	window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
	window.webContents.on("will-navigate", (event) => event.preventDefault());
	window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	window.on("blur", () => {
		// The first click finds Tedix in the background: bringing it forward
		// hands the keyboard to the main window a moment after the bar took
		// it, which closed the bar at once. That early loss gives it back.
		if (Date.now() - inputBarShownAt < 500) {
			setTimeout(() => {
				if (window.isDestroyed() || !window.isVisible()) return;
				window.focus();
			}, 50);
			return;
		}
		inputBarBlurredAt = Date.now();
		window.hide();
	});
	// Shown once its page is there, whichever of the two says so first.
	let shown = false;
	const first = () => {
		if (shown || window.isDestroyed()) return;
		shown = true;
		show(window);
	};
	if (!prepare) {
		window.once("ready-to-show", first);
		window.webContents.once("did-finish-load", first);
	}
	void window.loadFile(join(root, "input.html"));
}

/**
 * Opens Get help in the Tedix window, filled in with what setup found on this
 * Mac. The person reviews it and approves before it is sent, and gets a
 * receipt there. Without a signed-in Tedix window, the details are copied and
 * Settings says what to do instead.
 */
async function getHelp(): Promise<void> {
	const report = setupState().report;
	const view = windowState.os;
	const copied = () => {
		clipboard.writeText(report.slice(0, 20_000));
		helpNote =
			desktopSignIn.appSignIn.state === "in"
				? "Tedix could not open Get help. The setup details are copied: in Tedix, open Get help and paste them."
				: "Sign in to Tedix to send this. The setup details are copied: after signing in, open Get help and paste them.";
	};
	if (
		desktopSignIn.appSignIn.state !== "in" ||
		!view ||
		view.webContents.isDestroyed()
	) {
		copied();
		return refresh();
	}
	showMain();
	// The form opens in the Tedix page, which Settings would cover.
	closeSettings();
	const prefill = {
		title: "An agent will not connect on this Mac",
		expected: "The agent connects to Tedix and can run tasks.",
		actual: report,
		page: "Mac app: Settings > Setup details",
	};
	const opened = await view.webContents
		.executeJavaScript(
			`(async (detail) => {
				for (let tries = 0; tries < 50; tries++) {
					const event = new CustomEvent("tedix:get-help", { detail });
					window.dispatchEvent(event);
					if (detail.handled) return true;
					await new Promise((resolve) => setTimeout(resolve, 200));
				}
				return false;
			})(${JSON.stringify(prefill)})`,
		)
		.catch(() => false);
	log(
		`help: Get help ${opened ? "opened with the setup details" : "not opened; details copied"}`,
	);
	if (opened) helpNote = "";
	else copied();
	return refresh();
}

/**
 * Starts a new chat in the Tedix window with `text`: opens a new chat,
 * waits for its message field, fills it in and sends it. When the page
 * cannot send yet, the text stays in the field for the person to send.
 */
async function newChat(text: string): Promise<void> {
	inputBar?.hide();
	showMain();
	const view = windowState.os;
	if (!view || view.webContents.isDestroyed()) return;
	const current = URL.parse(view.webContents.getURL());
	const origin =
		current && isOsHost(current.host) ? current.origin : osOrigin();
	try {
		await view.webContents.loadURL(`${origin}/chat`);
	} catch {
		/* A redirect, such as to the sign-in, ends the load early. */
	}
	const outcome = await view.webContents
		.executeJavaScript(
			`(async (text) => {
				const wait = () => new Promise((resolve) => setTimeout(resolve, 200));
				for (let tries = 0; tries < 75; tries++) {
					if (location.pathname === "/login") return "sign-in";
					// The chat with a picked tedi and the workspace chat name their field differently.
					const field = document.querySelector('textarea[aria-label^="Message"]');
					if (field && !field.readOnly) {
						const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
						set.call(field, text);
						field.dispatchEvent(new Event("input", { bubbles: true }));
						field.focus();
						for (let waited = 0; waited < 25; waited++) {
							await wait();
							const send = field.closest("form")?.querySelector('button[type="submit"]');
							if (send && !send.disabled) {
								send.click();
								return "sent";
							}
						}
						return "filled";
					}
					await wait();
				}
				return "no message field";
			})(${JSON.stringify(text)})`,
		)
		.catch(() => "page error");
	log(`chat: new chat from the menu bar (${String(outcome)})`);
}

/**
 * Runs this Mac's runners as the app's child process. The first start on a
 * Mac that ran them with the CLI's login service removes that service and
 * opens Tedix at login instead, so the runners still start at login. A Mac
 * without runners starts them from Set up this Mac.
 */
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

async function takeOverRunners(): Promise<void> {
	if (process.platform !== "darwin") return;
	const tookOver = await removeLoginService();
	if (tookOver && app.isPackaged && !app.getLoginItemSettings().openAtLogin) {
		app.setLoginItemSettings({ openAtLogin: true });
		log("start: Tedix opens at login now, in place of the login service");
	}
	status ??= await loadStatus(cloudWaits());
	if (!tookOver && status.runners.length === 0) return;
	// Paused by the person: they stay stopped until Resume.
	if (runnersPaused()) return;
	const result = await startRunners();
	if (!result.ok) log(`runners: not started (${lastLine(result.output)})`);
	await refresh();
}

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

const desktopUpdates = createDesktopUpdates({
	root,
	localPage,
	quit,
	cloudWaits: (): boolean => cloudWaits(),
	refreshMenu: (): void => refreshMenu(),
	publish,
	refresh,
	openSettings: (section): void => openSettings(section),
	showRestarting: (dark): Promise<void> => showRestarting(dark),
	hideRestarting: (): void => hideRestarting(),
	waitForPage: (): Promise<void> => pageBack,
});
const {
	applyUpdate,
	ask,
	checkForUpdates,
	cliOffer,
	publishUpdate,
	updateView,
	updateWaitingFile,
} = desktopUpdates;

const {
	backToSetup,
	cloudWaits,
	createMainWindow,
	firstRun,
	fromLocalPage,
	hideRestarting,
	showRestarting,
	pageBack,
	showLaunchWindow,
	showMain,
	onThisMacOnly,
	openSettings,
	closeSettings,
	openSetup,
	osPageUrl,
	openOsPage,
	zoomItems,
} = createDesktopWindows({
	root,
	localPage,
	getAppSignIn: (): AppSignIn => desktopSignIn.appSignIn,
	getInputBar: () => inputBar,
	getQuestionWindow: () => desktopUpdates.question?.window,
	clearTrayCount: (): void => clearTrayCount(),
	readAppSignIn: (): Promise<void> => readAppSignIn(),
	openAppLink: (link): void => openAppLink(link),
	signIn: (): Promise<void> => signIn(),
	refresh,
	refreshSetupAndResume,
	updates: desktopUpdates,
});

const desktopSignIn = createDesktopSignIn({
	clearTrayCount: (): void => clearTrayCount(),
	setMenu: (): void => setMenu(),
	showMain,
	closeSettings,
	checkThisMac: (): void => checkThisMac(),
	refreshSetupAndResume,
	openSetup,
	openSettings,
});
const { openAppLink, readAppSignIn, signIn } = desktopSignIn;

const desktopMenu = createDesktopMenu({
	root,
	getStatus: () => status,
	getAppSignIn: () => desktopSignIn.appSignIn,
	openInputBar,
	openSettings,
	openSetup,
	reopenTedix,
	openOsPage,
	getHelp,
	pauseAsked,
	pauseMachineTools,
	restartRunners,
	registerNewChatHotkey,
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

if (!app.requestSingleInstanceLock()) app.quit();
else if (process.argv.includes("--local-model")) {
	void app.whenReady().then(() => {
		Menu.setApplicationMenu(
			Menu.buildFromTemplate([
				{ role: "appMenu" },
				{ role: "editMenu" },
				{ label: "View", submenu: zoomItems() },
				{ role: "windowMenu" },
			]),
		);
		app.on("activate", openLocalModelChat);
		app.on("second-instance", openLocalModelChat);
		app.on("window-all-closed", () => app.quit());
		openLocalModelChat();
	});
} else {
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
			if (windowState.quitting) return event.preventDefault();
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
		log(`start: version ${app.getVersion()}`);
		applyAppearance(settings().appearance ?? "system");
		if (process.argv.some((arg) => arg.startsWith("--local")))
			openLocalTedix(process.argv);
		// Read and deleted before anything else: only a start that follows a
		// click on the update button may replace the command-line tool.
		const clicked = takeUpdateClick();
		// An update click authorizes finishing the update, not opening Tedix OS.
		windowState.restoring = cloudWaits() ? undefined : clicked;
		// A wait for tasks does not outlive the app that chose it.
		rmSync(updateWaitingFile(), { force: true });
		setMenu();
		setDockMenu();

		// Opened at login, Tedix starts in the menu bar without a window.
		const atLogin = await openedAtLogin();
		const first = firstRun();
		createMainWindow();
		if (!isolatedDesktop) void removeOldRuntimes();
		if (first) {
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

		let picking = false;
		ipcMain.handle("pick-account", async (event, host: unknown) => {
			const window = fromLocalPage(event);
			if (picking || (host !== "codex" && host !== "claude")) return;
			const name = host === "codex" ? "Codex" : "Claude Code";
			picking = true;
			try {
				if (
					host === "claude" &&
					(
						await dialog.showMessageBox(window, {
							message: "Check connected Tedix accounts in Claude Code?",
							detail:
								"Claude uses a model call to read the profile on each Tedix connection.",
							buttons: ["Check accounts", "Cancel"],
							cancelId: 1,
						})
					).response !== 0
				)
					return;
				const accounts = await pluginAccounts(host);
				if (!accounts.length)
					throw new Error(
						"No selectable Tedix connections were found in this host.",
					);
				const preferred = preferredAccount(host);
				const { response } = await dialog.showMessageBox(window, {
					message: "Choose the Tedix account for " + name,
					detail:
						"New sessions on this Mac will use your choice. Desktop checks the selected connection before saving.",
					buttons: [
						...accounts.map((a) =>
							a.email === preferred ? a.email + " (preferred)" : a.email,
						),
						"Cancel",
					],
					cancelId: accounts.length,
				});
				const account = accounts[response];
				if (!account) return;
				const [actual] = await pluginAccounts(host, account);
				if (
					!actual ||
					actual.email.toLowerCase() !== account.email.toLowerCase()
				)
					throw new Error(
						"Selected " +
							account.email +
							", but the live plugin returned " +
							(actual?.email ?? "no identity") +
							". The choice was not saved.",
					);
				saveAccount(host, account);
				await dialog.showMessageBox(window, {
					message: name + " used " + actual.email,
					detail:
						"The live Tedix profile call succeeded. This account is now preferred for new sessions on this Mac.",
				});
			} catch (error) {
				await dialog.showMessageBox(window, {
					type: "warning",
					message: "Could not set the Tedix account",
					detail: error instanceof Error ? error.message : String(error),
				});
			} finally {
				picking = false;
			}
		});
		ipcMain.handle("state", (event) => {
			if (event.sender !== windowState.loginBanner?.webContents)
				fromLocalPage(event);
			return state();
		});
		ipcMain.handle(
			"set",
			async (event, index: number, key: RunnerField, value: unknown) => {
				fromLocalPage(event);
				if (
					isolatedDesktop ||
					!Number.isInteger(index) ||
					!RUNNER_FIELDS.includes(key)
				)
					return;
				if (
					value !== undefined &&
					typeof value !== "string" &&
					typeof value !== "boolean"
				)
					return;
				// Switching a tool off stops its tasks: ask first.
				const runner = status?.runners.find((row) => row.index === index);
				const runs =
					status?.activeTasks.filter(
						(task) => task.executor === runner?.executor,
					).length ?? 0;
				if (
					key === "enabled" &&
					value === false &&
					!(await agreeToStop("Switch off", runs))
				)
					return refresh();
				try {
					setRunnerField(index, key, value);
				} catch (error) {
					lastOutput = error instanceof Error ? error.message : String(error);
					log(`runners: ${key} for runner ${index} not saved: ${lastOutput}`);
					return refresh();
				}
				if (key === "enabled") matchOpenAtLogin();
				// The supervisor reads the file on its next check and starts or
				// stops only this runner; machine tools pick up a new name or
				// write setting once idle. Nothing else restarts.
				lastOutput = "";
				await startRunnersIfStopped();
				await refresh();
			},
		);
		ipcMain.handle("action", async (event, name: PanelAction) => {
			const asking = fromLocalPage(event);
			if (name === "save-claude-plugin") return saveClaudePlugin(asking);
			if (name === "get-help") return getHelp();
			if (name === "restart") return restartRunners(true);
			if (name === "pause") return pauseAsked();
			if (name === "cli-back") return void goBackCli();
			if (name === "setup-window") return openSetup();
			if (name === "check-updates") return checkForUpdates(true, true);
			if (name === "apply-update") return applyUpdate();
			if (name === "local-workspace") return openLocalTedix([], backToSetup);
			if (name === "check-local-models") {
				await scanLocalModels(true);
				return void refresh();
			}
			if (
				name === "start-local-workspace" ||
				name === "start-local-cloudflare"
			) {
				if (
					event.sender !== windowState.setupWindow?.webContents ||
					!bundledLocalAvailable()
				)
					return;
				// Trying it on this Mac: the Cloud window waits until asked for,
				// at this start and the next ones.
				windowState.localChosen = true;
				saveSettings({ onThisMac: true });
				openLocalTedix(
					[],
					backToSetup,
					name === "start-local-cloudflare" ? "cloudflare" : "workspace",
				);
				windowState.setupWindow.close();
				return;
			}
			if (name === "local-model") return openLocalModelChat();
			if (name === "open-logs") return void shell.openPath(configDir());
			if (name === "open-runners") return void openOsPage("/computers");
			if (name === "close-settings") return closeSettings();
			if (name === "open-routing") {
				const file = setupState().routing?.file;
				if (file) return void shell.openPath(file);
			}
			if (name === "close-setup" || name === "done-setup") {
				windowState.setupWindow?.close();
				if (name === "done-setup") return;
				showMain();
			}
		});
		ipcMain.handle("local-claude", async (event, connect: unknown) => {
			if (
				event.sender !== windowState.setupWindow?.webContents ||
				event.senderFrame !== event.sender.mainFrame ||
				!bundledLocalAvailable() ||
				typeof connect !== "boolean" ||
				localClaudeWorking
			)
				return;
			const progress = (message: string) => {
				localClaudeWorking = message;
				void publish();
			};
			localClaudeError = undefined;
			progress(
				connect
					? "Starting the local workspace…"
					: "Removing the local connection…",
			);
			try {
				if (connect) {
					await startBundledLocal(progress);
					progress("Connecting Claude Code to the local workspace…");
					await prepareLocalAgentGateway();
				}
				await configureLocalClaude(connect);
			} catch (error) {
				localClaudeError =
					error instanceof Error
						? error.message
						: "Could not change the local connection.";
			} finally {
				localClaudeWorking = undefined;
				await publish();
			}
		});
		ipcMain.handle("setup", async (event, action: SetupAction, id: unknown) => {
			const asking =
				event.sender === windowState.loginBanner?.webContents &&
				action === "sign-in" &&
				windowState.mainWindow
					? windowState.mainWindow
					: fromLocalPage(event);
			await setupAction(action, typeof id === "string" ? id : "", {
				chooseFolder: async () => {
					const options = {
						message: "Choose the project folder Tedix should work in",
						properties: ["openDirectory" as const],
					};
					const chosen = await dialog.showOpenDialog(asking, options);
					return chosen.canceled ? undefined : chosen.filePaths[0];
				},
				appSignIn: () => {
					log("sign-in: chosen in Set up this Mac or Settings");
					return signIn();
				},
				linkMac: async () => {
					const view = windowState.os;
					if (
						!view ||
						view.webContents.isDestroyed() ||
						!isOsHost(URL.parse(view.webContents.getURL())?.host ?? "")
					)
						throw new Error("Open Tedix in this app and sign in first.");
					const linked = await linkThisMac((script) =>
						view.webContents.executeJavaScript(script),
					);
					// The machine-tools runner sees the link on its next pass.
					log("link-mac: linked");
					return linked.name;
				},
				openSignIn: (url) => shell.openExternal(url),
				// Called once an agent was switched on for tasks.
				startRunnersIfStopped: startTaskRunners,
				confirmRemove: async (name) =>
					(
						await dialog.showMessageBox(asking, {
							type: "question",
							message: `Remove Tedix from ${name}?`,
							detail: `${name} is signed out of Tedix, and the Tedix plugin, hooks and connection are taken out of it. ${name} stops running Tedix tasks on this Mac. ${name} itself, its account and your other settings stay. You can choose Connect again at any time.`,
							buttons: ["Remove", "Cancel"],
							defaultId: 1,
							cancelId: 1,
						})
					).response === 0,
				tasksChanged: matchOpenAtLogin,
			});
			await refresh();
		});
		ipcMain.handle("copy", (event, text: unknown) => {
			fromLocalPage(event);
			if (typeof text === "string") clipboard.writeText(text.slice(0, 20_000));
		});
		ipcMain.handle("open", async (event, link: PanelLink) => {
			fromLocalPage(event);
			if (Object.hasOwn(APP_LINKS, link)) {
				const desktop = APP_LINKS[link as keyof typeof APP_LINKS];
				const path = desktopAppPath(desktop);
				const failure = path
					? await shell.openPath(path)
					: "The app was not found.";
				if (failure)
					await dialog.showMessageBox({
						type: "warning",
						message: "Could not open the app",
						detail: failure,
					});
				return;
			}
			const url =
				link === "install-t3"
					? await t3DownloadUrl(
							app.runningUnderARM64Translation ? "arm64" : process.arch,
						)
					: Object.hasOwn(PANEL_LINKS, link)
						? PANEL_LINKS[link as keyof typeof PANEL_LINKS]
						: undefined;
			if (!url) return;
			try {
				await shell.openExternal(url);
			} catch {
				const copy = await tell(
					"Could not open your browser",
					"Copy the link and paste it into your browser to continue.",
					["Copy link", "Cancel"],
				);
				if (copy === 0) clipboard.writeText(url);
			}
		});
		ipcMain.handle("open-work", (event, itemId: unknown) => {
			fromLocalPage(event);
			if (typeof itemId === "string" && /^[0-9a-f-]{36}$/.test(itemId))
				void openOsPage(`/work/items/${itemId}`);
		});
		ipcMain.handle("open-os", (event, path: unknown) => {
			fromLocalPage(event);
			if (typeof path === "string" && path.startsWith("/"))
				void openOsPage(path);
		});

		desktopUpdates.registerUpdateHandlers();
		ipcMain.handle("restart-runner", (event, index: unknown) => {
			fromLocalPage(event);
			if (Number.isInteger(index)) return restartRunner(index as number);
		});
		ipcMain.handle("appearance", (event, mode: unknown) => {
			fromLocalPage(event);
			if (mode !== "system" && mode !== "light" && mode !== "dark") return;
			saveSettings({ appearance: mode });
			applyAppearance(mode);
			return publish();
		});
		ipcMain.handle("open-at-login", (event, on: boolean) => {
			fromLocalPage(event);
			app.setLoginItemSettings({ openAtLogin: on === true });
			return publish();
		});
		ipcMain.handle("machine-tools-pause", (event, paused: unknown) => {
			fromLocalPage(event);
			return pauseMachineTools(paused === true);
		});
		ipcMain.handle("task-notifications", (event, on: unknown) => {
			fromLocalPage(event);
			saveSettings({ taskNotifications: on === true });
			if (on !== true) clearTrayCount();
			return publish();
		});

		app.on("second-instance", (_event, args) => {
			if (args.includes("--local-model")) return openLocalModelChat();
			// `open -na Tedix.app --args --local`: the Local Tedix window of this app.
			if (args.some((arg) => arg.startsWith("--local")))
				return openLocalTedix(args);
			const link = appLink(args);
			if (link) openAppLink(link);
			else reopenTedix();
		});
		// Only the input bar may start a chat from it.
		const fromInputBar = (event: { sender: Electron.WebContents }) =>
			event.sender === inputBar?.webContents;
		ipcMain.handle("new-chat", (event, text: unknown) => {
			if (!fromInputBar(event)) throw new Error("Not allowed");
			if (typeof text === "string" && text.trim())
				return newChat(text.trim().slice(0, 20_000));
		});
		ipcMain.handle("open-local-chat", (event) => {
			if (!fromInputBar(event)) throw new Error("Not allowed");
			inputBar?.hide();
			openLocalModelChat();
		});
		ipcMain.handle("input-close", (event) => {
			if (!fromInputBar(event)) throw new Error("Not allowed");
			inputBar?.hide();
		});
		// Tedix stays in the menu bar with no window open; only Quit ends it.
		app.on("window-all-closed", () => {});
		app.on("activate", reopenTedix);
		process.on("SIGTERM", () => quitFrom("a TERM signal"));
		powerMonitor.on("on-battery", () => void publish());
		powerMonitor.on("on-ac", () => void publish());
		powerMonitor.on("shutdown", () => {
			quit.source = "macOS shutting down";
		});
		// Quitting stops this Mac's runners first: they are this app's child.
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
				(status?.activeRuns ?? 0) > 0
			) {
				event.preventDefault();
				return void askToQuit();
			}
			if (!windowState.quitting) log(`quit: asked by ${quit.source}`);
			windowState.quitting = true;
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
			event.preventDefault();
			log("quit: stopping this Mac's runners first");
			void stopRunners().finally(async () => {
				log("quit: runners stopped");
				exitSoon();
				// A question answered a moment ago is still closing its window;
				// the quit waits for that, briefly, rather than run into it.
				await Promise.race([
					desktopUpdates.questionClosing,
					new Promise((resolve) => setTimeout(resolve, 1000)),
				]);
				log("quit: closing the app");
				app.quit();
			});
		});
		// Each step of a quit is logged, so a stall shows where it stopped.
		app.on("window-all-closed", () => {
			if (windowState.quitting) log("quit: windows closed");
		});
		app.on("will-quit", () => {
			globalShortcut.unregisterAll();
			if (windowState.quitting) log("quit: about to exit");
		});
		app.on("quit", () => log("quit: exited"));
		onRunnersChange(() => void refresh());
		setInterval(() => {
			void refresh();
			void refreshTrayCount();
			// While a browser sign-in is waiting, notice when it ends.
			if (desktopSignIn.appSignIn.waiting) void readAppSignIn();
		}, 5000);
		const refreshBackground = () => refreshSetup(false, cloudWaits());
		setInterval(refreshBackground, 25_000);
		powerMonitor.on("resume", refreshBackground);
		onSetupChange(() => void publish());
		onCliChange(() => void refreshBackground().then(refresh));
		void refreshSetup(true, cloudWaits()).then(async () => {
			// The second half of the click that restarted the app. It runs
			// before the runners start, so they start on the new tool.
			if (clicked) await desktopUpdates.finishClickedUpdate(clicked);
			if (!isolatedDesktop) await takeOverRunners();
			if (!cloudWaits()) await resumeTaskEnrollments(startTaskRunners);
		});
		// The app and the command-line tool have their own releases. By itself
		// the app at most asks, downloads a newer app and reads which
		// command-line tool is published; applying either takes a click.
		setTimeout(() => void checkForUpdates(false), 10_000);
		setInterval(() => void checkForUpdates(false), 60 * 60_000);
		void refresh();
	});
}
