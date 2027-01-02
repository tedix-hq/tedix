import { computer } from "./computer";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	app,
	BaseWindow,
	BrowserWindow,
	type WebPreferences,
	WebContentsView,
} from "electron";
import {
	createMainWindow,
	type MainWindowUpdates,
} from "./desktop-main-window";
import { createRestartOverlay } from "./desktop-restart-overlay";
import { createWindowNavigation, osPageUrl } from "./desktop-window-navigation";
import { osOrigin, windowColour, windowState } from "./desktop-window-state";
import { windowZoomItems } from "./desktop-window-zoom";
import { isOsHost, isOsPage, showsChat } from "./navigation";
import { saveSettings, settings } from "./setup-runtime";
import { type AppSignIn, refreshSetup } from "./setup-state";
import { windowFile } from "./window-bounds";

/** Whether the page shows an open dialog or menu, for Escape. */
const OPEN_OVERLAY = `[...document.querySelectorAll(
	'[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
)].some((overlay) => !overlay.closest('[inert], [aria-hidden="true"]') &&
	overlay.checkVisibility({ visibilityProperty: true }))`;

/** A Settings page; `updates` is the part of This Mac that shows them. */
export type SettingsSection = "this-mac" | "updates" | "coding-tools";

export function createDesktopWindows({
	root,
	openMacVoice,
	localPage,
	getAppSignIn,
	getInputBar,
	getQuestionWindow,
	clearTrayCount,
	readAppSignIn,
	openAppLink,
	taskPageOpened,
	signIn,
	refresh,
	refreshSetupAndResume,
	updates,
}: {
	root: string;
	localPage: WebPreferences;
	openMacVoice?: () => void;
	getAppSignIn: () => AppSignIn;
	getInputBar: () => BrowserWindow | undefined;
	getQuestionWindow: () => BrowserWindow | undefined;
	clearTrayCount: () => void;
	readAppSignIn: () => Promise<void>;
	openAppLink: (link: string | undefined) => void;
	taskPageOpened: (url: string) => void;
	signIn: () => Promise<void>;
	refresh: () => Promise<void>;
	refreshSetupAndResume: () => Promise<void>;
	updates: MainWindowUpdates;
}) {
	const { findSidebar } = updates;
	const navigation = createWindowNavigation({
		openAppLink,
		signIn,
		updateDock,
		showChat,
	});
	const restartOverlay = createRestartOverlay(root, localPage);
	const { showRestarting, hideRestarting, pageBack } = restartOverlay;

	/** Tedix on this Mac was chosen in the setup and nobody signed in since. */
	const onThisMacOnly = () =>
		settings().onThisMac === true && getAppSignIn().state !== "in";
	/**
	 * While the first-run setup waits for a choice, and after Tedix on this Mac
	 * was chosen, the app asks nothing of Tedix Cloud by itself until the person
	 * opens the Tedix window or signs in: no Tedix OS page, no sign-in check and
	 * no update check.
	 */
	const cloudWaits = () =>
		onThisMacOnly() || (firstRun() && getAppSignIn().state !== "in");

	/** Closing Tedix on this Mac brings back the setup, except on the way out. */
	function backToSetup(): void {
		if (windowState.quitting) return;
		windowState.localChosen = false;
		openSetup();
	}
	/** There once the person has been through the first-run setup. */
	const setUpFile = () => join(app.getPath("userData"), "set-up");
	/**
	 * A first run: this app has never been set up here and never kept a window
	 * size (an install from before this marker always did).
	 */
	const firstRun = () => !existsSync(setUpFile()) && !existsSync(windowFile());

	/** Shows the main window and puts Tedix back in the Dock. */
	function showMain(): void {
		const window = windowState.mainWindow;
		if (!window || window.isDestroyed()) return;
		const page = windowState.osPageOnShow;
		windowState.osPageOnShow = undefined;
		if (page) void windowState.os?.webContents.loadURL(page).catch(() => {});
		void app.dock?.show();
		if (window.isMinimized()) window.restore();
		window.show();
		window.focus();
	}

	async function showLaunchWindow(): Promise<void> {
		// Saved window bounds and a closed setup window do not prove sign-in.
		// After an update the restored page may still be renewing its session.
		// Let that page handle sign-in instead of opening Welcome over it.
		const browserSession = windowState.restoring
			? undefined
			: windowState.os?.webContents.session;
		// Only a clear "not signed in" opens the welcome screen. A slow or failed
		// answer opens Tedix as usual: its page asks to sign in when it must.
		let signedOut = false;
		try {
			const response = await browserSession?.fetch(
				`${osOrigin()}/auth/session-broker/status`,
				{
					cache: "no-store",
					credentials: "include",
					redirect: "error",
					signal: AbortSignal.timeout(2500),
				},
			);
			const status = (await response?.json()) as
				| { authenticated?: boolean; renewalRequired?: boolean }
				| undefined;
			signedOut =
				response?.ok === true &&
				status?.authenticated === false &&
				status?.renewalRequired !== true;
		} catch {
			// Offline or slow: not proof of being signed out.
		}
		if (
			windowState.quitting ||
			windowState.localChosen ||
			windowState.mainWindow?.isVisible() ||
			windowState.setupWindow?.isVisible()
		)
			return;
		if (signedOut && getAppSignIn().state !== "in") openSetup();
		else showMain();
	}

	/** Without a visible window, Tedix lives in the menu bar only. */
	function updateDock(): void {
		if (
			process.platform !== "darwin" ||
			windowState.quitting ||
			windowState.localChosen
		)
			return;
		const shown = [
			windowState.mainWindow,
			windowState.setupWindow,
			windowState.localSettings,
			...windowState.chatWindows,
		].some((window) => window && !window.isDestroyed() && window.isVisible());
		if (!shown) app.dock?.hide();
	}

	// The main OS view has no desktop bridge. Use the existing settings view
	// to show the live checklist when someone opens the computer setup page.
	function openSetupChecklist(url: string): void {
		if (isOsPage(url) && URL.parse(url)?.pathname === "/install")
			openSettings("coding-tools");
	}

	/**
	 * Settings: the Tedix OS Settings page, shown inside the main window — the
	 * same page the web shows, plus its This Mac and Agents sections, which
	 * appear only here where the app's bridge exists. Cmd+, opens it, and so
	 * does Settings… in the menu bar icon's menu; Escape or a link to another
	 * Tedix page goes back to it. Before sign-in, on this Mac, and from the
	 * setup or another app window, the page would need Tedix Cloud or hide the
	 * screen in front: the app's own Settings window opens instead.
	 */
	function openSettings(section?: SettingsSection): void {
		const main = windowState.mainWindow;
		const focused =
			BaseWindow.getFocusedWindow() ?? BrowserWindow.getFocusedWindow();
		if (
			!main ||
			main.isDestroyed() ||
			getAppSignIn().state !== "in" ||
			windowState.localChosen ||
			(focused && focused !== main)
		)
			return openLocalSettings(section);
		showMain();
		let view = windowState.settingsView;
		if (!view) {
			view = new WebContentsView({
				webPreferences: { ...localPage, partition: "persist:tedix-os" },
			});
			windowState.settingsView = view;
			const contents = view.webContents;
			navigation.configureOsNavigation(contents);
			contents.on("did-finish-load", () => {
				if (windowState.os && !windowState.os.webContents.isDestroyed())
					contents.setZoomLevel(windowState.os.webContents.getZoomLevel());
			});
			// An open dialog or menu gets Escape first; otherwise it closes
			// Settings. The key is held while the page answers, then sent on.
			let sendingEscape = false;
			contents.on("before-input-event", (event, input) => {
				if (input.type !== "keyDown" || input.key !== "Escape") return;
				if (sendingEscape) {
					sendingEscape = false;
					return;
				}
				event.preventDefault();
				void contents
					.executeJavaScript(OPEN_OVERLAY)
					.catch(() => false)
					.then((overlay) => {
						if (contents.isDestroyed()) return;
						if (!overlay) return closeSettings();
						sendingEscape = true;
						contents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
						contents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
					});
			});
			navigation.configureWindowOpen(contents);
			// Remembered so the next launch opens the same organization.
			contents.on("did-navigate", (_event, url, status) => {
				const page = URL.parse(url);
				if (page?.protocol === "https:" && isOsHost(page.host) && status < 400)
					if (settings().host !== page.host) saveSettings({ host: page.host });
				void readAppSignIn();
			});
			main.contentView.addChildView(view, 1);
		}
		const page = section === "updates" ? "this-mac#updates" : section;
		const path = page ? `/account/settings/${page}` : "/account/settings";
		void view.webContents.loadURL(osPageUrl(path));
		view.setVisible(true);
		windowState.layoutMain();
		view.webContents.focus();
		void refresh();
		void refreshSetupAndResume();
		void readAppSignIn();
	}

	/**
	 * The app's own Settings window. It needs no account. Escape, Close or
	 * the window's close button bring back the window that was in front;
	 * opening another window from it does not.
	 */
	let returnTo: BaseWindow | undefined;
	function openLocalSettings(section?: SettingsSection): void {
		const page =
			section === "coding-tools"
				? "account"
				: section === "updates"
					? "this-mac"
					: (section ?? "general");
		const open = windowState.localSettings;
		const focused =
			BaseWindow.getFocusedWindow() ?? BrowserWindow.getFocusedWindow();
		if (focused !== open) returnTo = focused ?? undefined;
		if (open && !open.isDestroyed()) {
			if (section)
				void open.loadFile(join(root, "settings.html"), { hash: page });
			open.show();
			open.focus();
			return;
		}
		const window = new BrowserWindow({
			width: 760,
			height: 540,
			minWidth: 620,
			minHeight: 420,
			title: "Settings",
			minimizable: false,
			fullscreenable: false,
			titleBarStyle: "hiddenInset",
			backgroundColor: windowColour(),
			webPreferences: localPage,
		});
		windowState.localSettings = window;
		window.setMenuBarVisibility(false);
		window.webContents.on("will-navigate", (event) => event.preventDefault());
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		window.on("closed", () => {
			if (windowState.localSettings === window)
				windowState.localSettings = undefined;
			const back = returnTo;
			returnTo = undefined;
			if (windowState.quitting) return;
			if (back && !back.isDestroyed() && back.isVisible()) back.focus();
			updateDock();
		});
		void app.dock?.show();
		void window.loadFile(join(root, "settings.html"), { hash: page });
		void refresh();
		void readAppSignIn();
	}

	/** `back`: the person dismissed Settings, so the prior window returns. */
	function closeSettings(back = false): void {
		const local = windowState.localSettings;
		if (!back) returnTo = undefined;
		if (local && !local.isDestroyed()) local.close();
		if (!windowState.settingsView?.getVisible()) return;
		windowState.settingsView.setVisible(false);
		windowState.layoutMain();
		windowState.os?.webContents.focus();
	}

	/**
	 * The Set up this Mac window: one step per screen. It opens by itself while
	 * the sign-in on this Mac is still to do, from the menu, and from a
	 * `tedix://setup` link.
	 */
	function openSetup(): void {
		void app.dock?.show();
		if (windowState.setupWindow && !windowState.setupWindow.isDestroyed())
			return windowState.setupWindow.show();
		const window = new BrowserWindow({
			width: 960,
			height: 620,
			title: `Set up this ${computer}`,
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			titleBarStyle: "hiddenInset",
			backgroundColor: windowColour(),
			webPreferences: localPage,
		});
		windowState.setupWindow = window;
		// Linux has no menu bar at the top of the screen: the window keeps its
		// own, so Check for Updates… and Check this computer can be reached.
		window.setMenuBarVisibility(process.platform === "linux");
		window.on("closed", () => {
			windowState.setupWindow = undefined;
			// Dismissing Welcome is not a choice to open Cloud now or at next launch.
			if (windowState.localChosen || getAppSignIn().state === "in")
				writeFileSync(setUpFile(), new Date().toISOString());
			if (
				!windowState.quitting &&
				!windowState.localChosen &&
				!cloudWaits() &&
				!windowState.mainWindow?.isVisible()
			)
				showMain();
			updateDock();
		});
		window.webContents.on("will-navigate", (event) => event.preventDefault());
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		// Coming back, from the browser or from installing or opening an app,
		// looks for apps again in full, at most every 15 seconds.
		let lookedAt = Date.now();
		window.on("focus", () => {
			const deep = Date.now() - lookedAt > 15_000;
			if (deep) lookedAt = Date.now();
			void refreshSetup(deep, cloudWaits());
			void readAppSignIn();
		});
		void window.loadFile(join(root, "setup.html"));
		void refresh();
		if (cloudWaits()) void refreshSetup(true, true);
		else void refreshSetupAndResume();
	}

	/** Shows a chat in the Tedix window, without a reload when it is there. */
	function showChat(page: string): void {
		showMain();
		closeSettings();
		const contents = windowState.os?.webContents;
		if (!contents || contents.isDestroyed()) return;
		if (!showsChat(contents.getURL(), page))
			void contents.loadURL(page).catch(() => {});
	}

	/**
	 * Shows a Tedix OS page in the Tedix window, in the organization open now
	 * unless the caller names the one the page belongs to.
	 */
	async function openOsPage(
		path: string,
		organization?: string,
	): Promise<void> {
		showMain();
		closeSettings();
		const view = windowState.os;
		if (!view || view.webContents.isDestroyed()) return;
		const url = organization ? `${organization}${path}` : osPageUrl(path);
		await view.webContents.loadURL(url).catch(() => {});
	}

	return {
		backToSetup,
		cloudWaits,
		createMainWindow: () =>
			createMainWindow({
				openMacVoice,
				root,
				localPage,
				cloudWaits,
				updateDock,
				clearTrayCount,
				readAppSignIn,
				taskPageOpened,
				openSetupChecklist,
				navigation,
				restartOverlay,
				updates,
			}),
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
		zoomItems: () =>
			windowZoomItems({ getInputBar, getQuestionWindow, findSidebar }),
	};
}
