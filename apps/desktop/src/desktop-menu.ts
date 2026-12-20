import { join } from "node:path";
import {
	app,
	clipboard,
	Menu,
	Notification,
	type MenuItemConstructorOptions,
	nativeImage,
	shell,
	Tray,
} from "electron";
import { desktopChannel, desktopName, isolatedDesktop } from "./channel";
import type { DesktopRunners } from "./desktop-runners";
import type { createDesktopUpdates } from "./desktop-updates";
import { windowState } from "./desktop-window-state";
import { DOCK_WAITING_ID, dockMenuItems } from "./dock-menu";
import { helpMenu } from "./help-menu";
import { reloadLocalTedix } from "./local-mode";
import { log } from "./log";
import { isOsPage } from "./navigation";
import { runnersPaused, runnersRunning } from "./runners";
import { settings } from "./setup-runtime";
import { type AppSignIn, refreshSetup, setupState } from "./setup-state";
import { configDir } from "./shell";
import type { Status } from "./status";
import { bindTrayMenu, diagnosticItems, trayStatus } from "./tray-menu";
import { downloadPercent, readyVersion } from "./update";
import {
	COPY_PAGE_LINK_ID,
	OPEN_IN_BROWSER_ID,
	pageLinkItems,
	shareablePageUrl,
} from "./view-menu";

export function createDesktopMenu({
	root,
	getStatus,
	getAppSignIn,
	openInputBar,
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
	openSettings: (section?: "this-mac" | "coding-tools") => void;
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
	>;
}) {
	const { applyUpdate, checkForUpdates, cliOffer } = updates;
	let loginBadge = false;

	/** What the menus show that can change, so they are rebuilt only then. */
	let menuKey: string | undefined;
	function refreshMenu(): void {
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
	 * Again" after a failure, and otherwise Check for Updates… (`withCheck`: the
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
			];
		if (cliOffer())
			return [{ label: "Update Tedix", click: () => void applyUpdate() }];
		const percent = downloadPercent();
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
		return withCheck
			? [
					{
						label: "Check for Updates…",
						click: () => void checkForUpdates(true),
					},
				]
			: [];
	}

	function navigate(action: "back" | "forward" | "reload"): void {
		const contents = windowState.os?.webContents;
		if (action === "back") contents?.navigationHistory.goBack();
		else if (action === "forward") contents?.navigationHistory.goForward();
		else contents?.reload();
	}

	function newChatItem(): MenuItemConstructorOptions {
		return {
			label: "New Chat…",
			accelerator: "CmdOrCtrl+N",
			click: () => openInputBar(),
		};
	}

	function setMenu(): void {
		const settingsItem: MenuItemConstructorOptions = {
			label: "Settings…",
			accelerator: "CmdOrCtrl+,",
			click: () => openSettings(),
		};
		const mac = process.platform === "darwin";
		const menu = Menu.buildFromTemplate([
			{
				label: mac ? app.name : "Tedix",
				// Short, like other Mac apps: everything else is in Settings.
				submenu: [
					...(mac ? [{ role: "about" as const }] : []),
					...updateItems(true),
					{ type: "separator" },
					settingsItem,
					{ label: "Set up this Mac…", click: () => openSetup() },
					{ label: "Check this Mac…", click: checkThisMac },
					{ type: "separator" },
					...(mac
						? [
								{ role: "services" as const },
								{ type: "separator" as const },
								{ role: "hide" as const },
								{ role: "hideOthers" as const },
								{ role: "unhide" as const },
								{ type: "separator" as const },
							]
						: []),
					{
						label: mac ? `Quit ${app.name}` : "Quit",
						accelerator: "CmdOrCtrl+Q",
						click: () => quitFrom("the app menu or Cmd+Q"),
					},
				],
			},
			{ label: "File", submenu: [newChatItem()] },
			{ role: "editMenu" },
			{
				label: "View",
				submenu: [
					{
						label: "Tedix Home",
						accelerator: "CmdOrCtrl+Shift+H",
						click: () => void openOsPage("/"),
					},
					{
						label: "Back",
						accelerator: "CmdOrCtrl+[",
						click: () => navigate("back"),
					},
					{
						label: "Forward",
						accelerator: "CmdOrCtrl+]",
						click: () => navigate("forward"),
					},
					{
						label: "Reload",
						accelerator: "CmdOrCtrl+R",
						click: (_item, focused) => {
							if (!reloadLocalTedix(focused)) navigate("reload");
						},
					},
					{
						label: "Reload Without Cache",
						accelerator: "CmdOrCtrl+Shift+R",
						click: (_item, focused) => {
							if (!reloadLocalTedix(focused))
								windowState.os?.webContents.reloadIgnoringCache();
						},
					},
					{ type: "separator" },
					...pageLinkItems(
						currentPageUrl,
						(url) => void shell.openExternal(url),
						(text) => clipboard.writeText(text),
					),
					{ type: "separator" },
					...zoomItems(),
				],
			},
			{ role: "windowMenu" },
			helpMenu(
				() => void getHelp(),
				(url) => void shell.openExternal(url),
			),
		]);
		Menu.setApplicationMenu(menu);
		// The page changes while the menu stays, so check it each time View opens.
		menu.items
			.find((entry) => entry.label === "View")
			?.submenu?.on("menu-will-show", () => {
				const shareable = shareablePageUrl(currentPageUrl()) !== undefined;
				for (const id of [OPEN_IN_BROWSER_ID, COPY_PAGE_LINK_ID]) {
					const entry = menu.getMenuItemById(id);
					if (entry) entry.enabled = shareable;
				}
			});
	}

	function currentPageUrl(): string | undefined {
		const contents = windowState.os?.webContents;
		return contents && !contents.isDestroyed() ? contents.getURL() : undefined;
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
		if (runnersPaused()) return "Tasks are paused";
		return runnersRunning() ? "" : "Tasks are not running";
	}

	/**
	 * Pause or Resume in the menu bar icon's menu.
	 */
	function runnersItem(): MenuItemConstructorOptions {
		if (isolatedDesktop)
			return { label: "Manage tasks in Tedix (Stable)", enabled: false };
		if (restartState.pending)
			return { label: "Starting Tasks…", enabled: false };
		return runnersPaused() || !runnersRunning()
			? {
					label: "Resume Tasks",
					click: () => {
						// A menu item built before a successful Resume may still fire.
						if (runnersPaused() || !runnersRunning()) void restartRunners();
					},
				}
			: {
					// Pausing stops the tasks running on this Mac, so it says how many.
					label: "Pause Tasks",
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
		if (!Notification.isSupported() || !Array.isArray(ids)) return;
		const origin = new URL(url).origin;
		const now = Date.now();
		for (const [key, expiresAt] of machineNoticesSeen) {
			if (expiresAt <= now) machineNoticesSeen.delete(key);
		}
		for (const id of ids) {
			if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) continue;
			const key = `${origin}/${id}`;
			if (machineNoticesSeen.has(key)) continue;
			machineNoticesSeen.set(key, now + 60 * 60_000);
			const path = `/work?tab=needs-you&type=approvals&approval=${id}`;
			const notice = new Notification({
				title: "Machine write needs approval",
				body: "A tedi is waiting for approval to use your computer.",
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
		const { title, tooltip, menuLabel } = trayStatus(loginBadge, waitingCount);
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
		dock?.setBadge(menuLabel ? title : "");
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
		openSettings("this-mac");
		void refreshSetup(true);
	}

	/** Right click on the menu bar icon. */
	function trayMenu(): Menu {
		const status = getStatus();
		const { menuLabel } = trayStatus(loginBadge, waitingCount);
		const message = runnerMessage();
		return Menu.buildFromTemplate([
			{ label: `Open ${desktopName}`, click: reopenTedix },
			...(menuLabel
				? [
						{
							label: menuLabel,
							click: () =>
								void openOsPage("/work?tab=needs-you&type=decisions"),
						},
					]
				: []),
			newChatItem(),
			{ type: "separator" },
			// Keep the outcome visible even if Settings cannot load.
			...(message ? [{ label: message, enabled: false }] : []),
			runnersItem(),
			...(status?.servingIndex === undefined
				? []
				: [
						{
							label: `Machine edits: ${status.machineWrite ? "on" : "off"}`,
							click: () => openSettings("this-mac"),
						},
						...(machineApprovals > 0
							? [
									{
										label: `${machineApprovals} machine ${machineApprovals === 1 ? "write" : "writes"} to approve`,
										click: () =>
											void openOsPage("/work?tab=needs-you&type=approvals"),
									},
								]
							: []),
						{
							label: status.machineToolsPaused
								? "Resume Machine Tools"
								: "Pause Machine Tools",
							click: () => void pauseMachineTools(!status.machineToolsPaused),
						},
					]),
			{ type: "separator" },
			...updateItems(false),
			{ label: "Check this Mac…", click: checkThisMac },
			{ label: "Settings…", click: () => openSettings() },
			...diagnosticItems(
				() => void shell.openPath(configDir()),
				() => clipboard.writeText(setupState().report.slice(0, 20_000)),
			),
			{ type: "separator" },
			{
				label: `Quit ${desktopName}`,
				click: () => quitFrom("the menu bar icon"),
			},
		]);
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
					newChatItem(),
					openOsPage,
					() => openSettings(),
					trayStatus(loginBadge, waitingCount).menuLabel,
				),
			),
		);
	}

	return {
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
