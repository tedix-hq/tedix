import { Computer, computer } from "./computer";
import { join } from "node:path";
import {
	app,
	Menu,
	Notification,
	type MenuItemConstructorOptions,
	nativeImage,
	powerMonitor,
	shell,
	Tray,
} from "electron";
import { desktopChannel, desktopName, isolatedDesktop } from "./channel";
import {
	appMenu,
	bindViewMenu,
	newChatItem,
	trayMenuItems,
	viewMenu,
} from "./desktop-menu-items";
import type { DesktopRunners } from "./desktop-runners";
import { type createDesktopUpdates, noTasksRun } from "./desktop-updates";
import type { SettingsSection } from "./desktop-windows";
import { windowState } from "./desktop-window-state";
import { DOCK_WAITING_ID, dockMenuItems } from "./dock-menu";
import { helpMenu } from "./help-menu";
import { log } from "./log";
import { canNotify } from "./mac-notifications";
import { isOsPage } from "./navigation";
import { runsRunners } from "./platform";
import {
	RESUME_WORK,
	runnersPaused,
	runnersProblem,
	runnersRetrying,
	runnersRunning,
	runnersStarting,
} from "./runner-state";
import { settings } from "./setup-runtime";
import { type AppSignIn, refreshSetup } from "./setup-state";
import type { Status } from "./status";
import { bindTrayMenu, trayStatus } from "./tray-menu";
import { downloadPercent, preparingUpdate, readyVersion } from "./update";

const NOT_RECEIVING = `This ${computer} isn’t receiving work`;

export function createDesktopMenu({
	root,
	getStatus,
	getAppSignIn,
	openInputBar,
	openMacVoice,
	openSettings,
	openSetup,
	reopenTedix,
	openOsPage,
	getHelp,
	pauseAsked,
	pauseMachineTools,
	restartRunners,
	restartState,
	registerNewChatHotkey,
	quitFrom,
	zoomItems,
	updates,
}: {
	root: string;
	getStatus: () => Status | undefined;
	getAppSignIn: () => AppSignIn;
	openInputBar: (prepare?: boolean) => void;
	openMacVoice: (() => void) | undefined;
	openSettings: (section?: SettingsSection) => void;
	openSetup: () => void;
	reopenTedix: () => void;
	openOsPage: (path: string) => Promise<void>;
	getHelp: () => Promise<void>;
	pauseAsked: () => Promise<void>;
	pauseMachineTools: (paused: boolean) => Promise<void>;
	restartRunners: () => Promise<void>;
	restartState: DesktopRunners["restartState"];
	registerNewChatHotkey: () => void;
	quitFrom: (source: string) => void;
	zoomItems: () => MenuItemConstructorOptions[];
	updates: Pick<
		ReturnType<typeof createDesktopUpdates>,
		| "applying"
		| "updateCheck"
		| "failure"
		| "fetchFailure"
		| "checkFailure"
		| "applyUpdate"
		| "checkForUpdates"
		| "cliOffer"
		| "updateView"
	>;
}) {
	const { applyUpdate, checkForUpdates, cliOffer } = updates;
	let loginBadge = false;
	let scheduled: { version: string; timer: NodeJS.Timeout } | undefined;

	function cancelIdleInstall() {
		clearTimeout(scheduled?.timer);
		scheduled = undefined;
	}

	function idle() {
		return (
			!windowState.quitting &&
			!windowState.localChosen &&
			!windowState.setupWindow &&
			!windowState.localSettings &&
			!windowState.settingsView?.getVisible() &&
			!getAppSignIn().waiting &&
			!updates.updateCheck &&
			!updates.applying &&
			!updates.failure &&
			!updates.fetchFailure &&
			!restartState.pending &&
			powerMonitor.getSystemIdleTime() >= 300
		);
	}

	function scheduleIdleInstall(version: string) {
		cancelIdleInstall();
		const check = async () => {
			if (scheduled?.version !== version || readyVersion() !== version) return;
			const current = scheduled;
			if (idle()) {
				const free = await noTasksRun();
				// The user may cancel or return to the Mac during the scan.
				if (scheduled !== current || readyVersion() !== version) return;
				if (free && idle()) {
					cancelIdleInstall();
					refreshMenu();
					return applyUpdate();
				}
			}
			current.timer = setTimeout(check, 30_000).unref();
		};
		scheduled = { version, timer: setTimeout(check, 30_000).unref() };
	}

	/** What the menus show that can change, so they are rebuilt only then. */
	let menuKey: string | undefined;
	function refreshMenu(): void {
		if (
			scheduled &&
			(scheduled.version !== readyVersion() ||
				updates.applying ||
				updates.failure)
		)
			cancelIdleInstall();
		if (needsResume() !== resumeShown) updateTrayStatus();
		const key = `${runnersItem().label}|${updateItems(true)
			.map((item) => `${item.label}${item.enabled}`)
			.join()}`;
		if (key === menuKey || !app.isReady()) return;
		menuKey = key;
		setMenu();
	}

	/**
	 * The update line names the version and restart while an
	 * update is ready (a click updates at once), a greyed-out line saying what
	 * is happening while it checks, downloads or updates, "Update Failed · Try
	 * Again" after a failure, the reminder of an old version where the app does
	 * not look by itself, and otherwise Check for Updates… (`withCheck`: the
	 * Tedix menu only; the menu bar icon's menu shows nothing then).
	 */
	function updateItems(withCheck: boolean): MenuItemConstructorOptions[] {
		const busy = (label: string) => [{ label, enabled: false }];
		if (updates.applying)
			return busy(
				updates.applying === "Updating…" ? "Updating Tedix…" : updates.applying,
			);
		if (updates.failure || updates.fetchFailure)
			return [
				{ label: "Update Failed · Try Again", click: () => void applyUpdate() },
			];
		const version = readyVersion();
		if (version)
			return [
				{
					label: `Restart and Install ${version}`,
					click: () => void applyUpdate(),
				},
				{
					label: scheduled
						? "Cancel Idle Update"
						: `Install When ${Computer} Is Idle`,
					click: () => {
						if (scheduled) cancelIdleInstall();
						else if (readyVersion() === version) scheduleIdleInstall(version);
						refreshMenu();
					},
				},
			];
		if (cliOffer())
			return [{ label: "Update Tedix", click: () => void applyUpdate() }];
		const percent = downloadPercent();
		if (preparingUpdate()) return busy("Preparing Update…");
		if (percent !== undefined) return busy(`Downloading Update… ${percent}%`);
		if (updates.updateCheck?.requestedFrom)
			return busy("Checking for Updates…");
		if (updates.checkFailure)
			return [
				{
					label: "Couldn’t Check · Try Again",
					click: () => void applyUpdate(),
				},
			];
		const { kind, text } = updates.updateView();
		if (kind === "reminder")
			return [{ label: text, click: () => void applyUpdate() }];
		return withCheck
			? [
					{
						label: "Check for Updates…",
						click: () => void checkForUpdates(true),
					},
				]
			: [];
	}

	function setMenu(): void {
		const menu = Menu.buildFromTemplate([
			appMenu({
				updateItems: updateItems(true),
				// Elsewhere the tray icon's menu, which has it on macOS, does not open.
				runnerItem: computer === "Mac" ? undefined : runnersItem(),
				openSettings,
				openSetup,
				checkThisMac,
				quitFrom,
			}),
			{
				label: "File",
				submenu: [
					newChatItem(openInputBar),
					...(process.platform === "darwin" && openMacVoice
						? [{ label: "Control Mac…", click: openMacVoice }]
						: []),
					// The message box keeps a large paste in the text on this
					// shortcut; macOS only pastes for a shortcut in the menu.
					{
						role: "pasteAndMatchStyle",
						accelerator: "CmdOrCtrl+Shift+V",
						visible: false,
						acceleratorWorksWhenHidden: true,
					},
				],
			},
			{ role: "editMenu" },
			viewMenu(openOsPage, zoomItems),
			{ role: "windowMenu" },
			helpMenu(
				() => void getHelp(),
				(url) => void shell.openExternal(url),
			),
		]);
		Menu.setApplicationMenu(menu);
		bindViewMenu(menu);
	}

	/**
	 * The menu bar icon: the astronaut of the app icon, from the helmet to the
	 * waving hand, cut out of its dark tile. Its light parts become one colour
	 * that macOS tints for light and dark menu bars. It is 18 points high, the
	 * size of the other icons in the menu bar.
	 */
	function trayImage(): Electron.NativeImage {
		const points = 18;
		const scale = 2;
		const size = points * scale;
		const icon = nativeImage.createFromPath(
			join(
				root,
				desktopChannel === "nightly"
					? "assets/icon-nightly.png"
					: "assets/icon.png",
			),
		);
		// Where the figure's upper half is in the 1024-pixel icon.
		const unit = icon.getSize().width / 1024;
		const pixels = icon
			.crop({
				x: Math.round(290 * unit),
				y: Math.round(195 * unit),
				width: Math.round(520 * unit),
				height: Math.round(520 * unit),
			})
			.resize({ width: size, height: size, quality: "best" })
			.toBitmap();
		for (let at = 0; at < pixels.length; at += 4) {
			const light = (pixels[at]! + pixels[at + 1]! + pixels[at + 2]!) / 3;
			// The suit is opaque, its purple parts half so, the tile and visor clear.
			const shown = pixels[at + 3] === 0 ? 0 : (light - 60) / 120;
			pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
			pixels[at + 3] = Math.round(255 * Math.max(0, Math.min(1, shown)));
		}
		const image = nativeImage.createFromBitmap(pixels, {
			width: size,
			height: size,
			scaleFactor: scale,
		});
		image.setTemplateImage(true);
		return image;
	}

	function runnerMessage(): string {
		if (isolatedDesktop || restartState.pending) return "";
		if (restartState.error) return restartState.error;
		if (runnersPaused()) return `Work on this ${computer} is paused`;
		return runnersRunning() ? "" : NOT_RECEIVING;
	}

	/** The problem Tedix last said it would try to solve by itself. */
	let retriedProblem: string | undefined;
	/** Whether the menu bar icon shows that the person should choose Resume. */
	let resumeShown = false;

	/**
	 * The supervisor stopped with a problem, Tedix does not try again by itself,
	 * and Resume in the menu can start it.
	 */
	function needsResume(): boolean {
		const problem = runnersProblem();
		// Between the end of the wait and the new process, nothing says that a
		// retry is under way, but the problem is still the one it waited with.
		if (runnersRetrying()) retriedProblem = problem;
		return (
			Boolean(problem) &&
			problem !== retriedProblem &&
			runsRunners &&
			!isolatedDesktop &&
			// A copy run from source leaves the work to the installed app.
			(app.isPackaged || process.env.TEDIX_DEV_RUNNERS === "1") &&
			!restartState.pending &&
			!runnersStarting() &&
			!runnersPaused()
		);
	}

	/**
	 * Pause or Resume, in the menu bar icon's menu or, on Linux, the Tedix menu.
	 */
	function runnersItem(): MenuItemConstructorOptions {
		if (isolatedDesktop)
			return {
				label: `Manage work on this ${computer} in Tedix (Stable)`,
				enabled: false,
			};
		if (restartState.pending)
			return { label: `Connecting This ${Computer}…`, enabled: false };
		return runnersPaused() || !runnersRunning()
			? {
					label: RESUME_WORK,
					click: () => {
						// A menu item built before a successful Resume may still fire.
						if (runnersPaused() || !runnersRunning()) void restartRunners();
					},
				}
			: {
					// Pausing stops the tasks running on this Mac, so it says how many.
					label: `Pause Work on This ${Computer}`,
					click: () => void pauseAsked(),
				};
	}

	let tray: Tray | undefined;
	let waitingCount: unknown;
	/** Machine writes waiting for the person's approval, as the page last said. */
	let machineApprovals = 0;
	let trayRead = 0;
	const machineNoticesSeen = new Map<string, number>();
	const machineNotices = new Set<Notification>();

	function notifyMachineApprovals(url: string, ids: unknown): void {
		if (!Array.isArray(ids)) return;
		const origin = new URL(url).origin;
		const now = Date.now();
		for (const [key, expiresAt] of machineNoticesSeen) {
			if (expiresAt <= now) machineNoticesSeen.delete(key);
		}
		for (const id of ids) {
			if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) continue;
			const key = `${origin}/${id}`;
			if (machineNoticesSeen.has(key)) continue;
			// Not marked as seen: once notifications are on, it still shows.
			if (!canNotify()) return;
			machineNoticesSeen.set(key, now + 60 * 60_000);
			const path = `/work?tab=needs-you&type=approvals&approval=${id}`;
			const notice = new Notification({
				title: `Review a request to change this ${computer}`,
				body: "A tedi wants to change files or run a command. Review the request before allowing it.",
			});
			machineNotices.add(notice);
			notice.once("click", () => {
				machineNotices.delete(notice);
				const current = windowState.os?.webContents.getURL();
				if (current && isOsPage(current) && new URL(current).origin === origin)
					void openOsPage(path);
				else void shell.openExternal(new URL(path, origin).href);
			});
			notice.once("close", () => machineNotices.delete(notice));
			notice.show();
		}
	}

	function updateTrayStatus(): void {
		resumeShown = needsResume();
		const { title, tooltip, menuLabel, count } = trayStatus(
			loginBadge,
			waitingCount,
			resumeShown ? NOT_RECEIVING : "",
		);
		const channel =
			desktopChannel === "nightly" ? "Nightly" : isolatedDesktop ? "Local" : "";
		tray?.setTitle([channel, title].filter(Boolean).join(" "));
		tray?.setToolTip(tooltip.replace("Tedix", desktopName));
		const dock = app.dock;
		const waitingItem = dock?.getMenu()?.getMenuItemById(DOCK_WAITING_ID);
		if (waitingItem) {
			waitingItem.label = menuLabel;
			waitingItem.visible = Boolean(menuLabel);
		}
		dock?.setBadge(count);
	}

	function clearTrayCount(): void {
		trayRead++;
		waitingCount = undefined;
		updateTrayStatus();
	}

	async function refreshTrayCount(): Promise<void> {
		const contents = windowState.os?.webContents;
		if (
			!contents ||
			contents.isDestroyed() ||
			!isOsPage(contents.getURL()) ||
			getAppSignIn().state !== "in" ||
			loginBadge ||
			settings().taskNotifications === false
		) {
			machineApprovals = 0;
			if (waitingCount !== undefined) clearTrayCount();
			return;
		}
		const read = ++trayRead;
		const url = contents.getURL();
		const snapshot = await contents
			.executeJavaScript(`({
				count: document.querySelector("data[data-tedix-waiting]")?.value,
				machineApprovals: Array.from(document.querySelectorAll("data[data-tedix-machine-approval]"), (node) => node.value)
			})`)
			.catch(() => undefined);
		if (
			read !== trayRead ||
			contents.isDestroyed() ||
			contents.getURL() !== url
		)
			return;
		notifyMachineApprovals(url, snapshot?.machineApprovals);
		machineApprovals = Array.isArray(snapshot?.machineApprovals)
			? snapshot.machineApprovals.length
			: 0;
		const count: unknown = snapshot?.count;
		if (count === waitingCount) return;
		waitingCount = count;
		updateTrayStatus();
	}

	/**
	 * Check this Mac: opens Settings where the result shows and runs every setup
	 * check again; the row names the first thing to fix.
	 */
	function checkThisMac(): void {
		log("check: Check this Mac chosen");
		openSettings("updates");
		void refreshSetup(true);
	}

	/** Right click on the menu bar icon. */
	function trayMenu(): Menu {
		const status = getStatus();
		const { menuLabel } = trayStatus(loginBadge, waitingCount);
		return Menu.buildFromTemplate(
			trayMenuItems({
				status,
				menuLabel,
				runnerMessage: runnerMessage(),
				runnerItem: runnersItem(),
				updateItems: updateItems(false),
				machineApprovals,
				reopenTedix,
				openInputBar,
				openOsPage,
				openSettings,
				pauseMachineTools,
				checkThisMac,
				quitFrom,
			}),
		);
	}

	function createTray(): void {
		tray = new Tray(trayImage());
		registerNewChatHotkey();
		updateTrayStatus();
		bindTrayMenu(tray, openInputBar, trayMenu);
		openInputBar(true);
	}

	function setDockMenu(): void {
		app.dock?.setMenu(
			Menu.buildFromTemplate(
				dockMenuItems(
					newChatItem(openInputBar),
					openOsPage,
					() => openSettings(),
					trayStatus(loginBadge, waitingCount).menuLabel,
				),
			),
		);
	}

	return {
		trayBounds: () => tray?.getBounds(),
		checkThisMac,
		clearTrayCount,
		createTray,
		refreshMenu,
		refreshTrayCount,
		setDockMenu,
		setMenu,
		get loginBadge() {
			return loginBadge;
		},
		set loginBadge(needsSignIn: boolean) {
			loginBadge = needsSignIn;
		},
	};
}
