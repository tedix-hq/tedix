import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	app,
	type BaseWindow,
	BrowserWindow,
	clipboard,
	dialog,
	type IpcMainInvokeEvent,
	type MenuItemConstructorOptions,
	nativeTheme,
	shell,
	type WebPreferences,
	WebContentsView,
} from "electron";
import { desktopName } from "./channel";
import type { UpdateClick } from "./cli";
import type { createDesktopUpdates } from "./desktop-updates";
import { log } from "./log";
import {
	isDesktopOauthHandoff,
	isOsHost,
	isOsPage,
	mainPageAllowed,
	recoveryPage,
} from "./navigation";
import { loginRecoveryState } from "./setup-login-recovery";
import { saveSettings, settings } from "./setup-runtime";
import { type AppSignIn, refreshSetup, setupState } from "./setup-state";
import { readyVersion } from "./update";
import { defaultBounds, savedBounds, windowFile } from "./window-bounds";

export const windowState: {
	mainWindow?: BrowserWindow;
	os?: WebContentsView;
	loginBanner?: WebContentsView;
	settingsView?: WebContentsView;
	setupWindow?: BrowserWindow;
	/** The person chose Try it on this Mac in the first-run setup. */
	localChosen: boolean;
	/** The Tedix OS page the main window loads once it is first shown. */
	osPageOnShow?: string;
	/** Quit was chosen: windows really close now instead of hiding. */
	quitting: boolean;
	/** This start follows a click to update: what it reopens and how it looks. */
	restoring?: UpdateClick;
	layoutMain: () => void;
} = { localChosen: false, quitting: false, layoutMain: () => {} };

/**
 * Tedix OS lives at `os.tedix.dev`, where the sign-in picks the organization,
 * and at `<organization>.os.tedix.dev`. The app opens the one used last.
 */
export function osOrigin(): string {
	const host = settings().host ?? "";
	return `https://${isOsHost(host) ? host : "os.tedix.dev"}`;
}

/** Tells the person what happened; `detail` says what to do next. */
export async function tell(message: string, detail: string, buttons = ["OK"]) {
	await app.whenReady();
	const options = {
		type: "info" as const,
		message,
		detail,
		buttons,
		defaultId: 0,
		cancelId: buttons.length - 1,
	};
	const window =
		windowState.mainWindow?.isDestroyed() ||
		!windowState.mainWindow?.isVisible()
			? undefined
			: windowState.mainWindow;
	const { response } = window
		? await dialog.showMessageBox(window, options)
		: await dialog.showMessageBox(options);
	return response;
}

export const windowColour = () =>
	nativeTheme.shouldUseDarkColors ? "#1a1a1c" : "#fafafa";

type WindowUpdates = Pick<
	ReturnType<typeof createDesktopUpdates>,
	| "checkOnFocus"
	| "applyUpdate"
	| "setUpdateButton"
	| "updateView"
	| "noteEntry"
	| "overlay"
	| "findSidebar"
	| "watchSidebar"
	| "restoreSidebarRoom"
	| "setPageDark"
	| "publishUpdate"
>;

export function createDesktopWindows({
	root,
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
	updates: WindowUpdates;
}) {
	const {
		checkOnFocus,
		setUpdateButton,
		updateView,
		noteEntry,
		overlay,
		findSidebar,
		watchSidebar,
		restoreSidebarRoom,
		setPageDark,
		publishUpdate,
	} = updates;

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

	/**
	 * "Restarting Tedix…" over the whole main window while an update restarts
	 * the app, instead of an empty window: shown by the app that quits, and by
	 * the start that follows until its page has loaded.
	 */
	let restartingView: WebContentsView | undefined;
	let restarted = () => {};
	/** Settles once the start after an update shows its page again. */
	const pageBack = new Promise<void>((settle) => {
		restarted = settle;
	});
	/** Settles once the screen has painted, or after a second at most. */
	function showRestarting(dark: boolean): Promise<void> {
		const window = windowState.mainWindow;
		if (!window || window.isDestroyed() || restartingView)
			return Promise.resolve();
		const view = new WebContentsView({ webPreferences: localPage });
		restartingView = view;
		view.setBackgroundColor(dark ? "#0b0b0c" : "#fafafa");
		view.webContents.on("will-navigate", (event) => event.preventDefault());
		const { width, height } = window.getContentBounds();
		view.setBounds({ x: 0, y: 0, width, height });
		window.contentView.addChildView(view);
		const painted = new Promise<void>((done) => {
			view.webContents.once("did-finish-load", () => setTimeout(done, 100));
			setTimeout(done, 1000);
		});
		void view.webContents.loadFile(
			join(root, "restarting.html"),
			dark ? { hash: "dark" } : {},
		);
		return painted;
	}
	function hideRestarting(): void {
		restarted();
		const view = restartingView;
		restartingView = undefined;
		if (!view) return;
		if (windowState.mainWindow && !windowState.mainWindow.isDestroyed())
			windowState.mainWindow.contentView.removeChildView(view);
		view.webContents.close();
	}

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
		const browserSession = windowState.os?.webContents.session;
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
		const shown = [windowState.mainWindow, windowState.setupWindow].some(
			(window) => window && !window.isDestroyed() && window.isVisible(),
		);
		if (!shown) app.dock?.hide();
	}

	/**
	 * The main window: the Tedix OS chat fills it, with the macOS window buttons
	 * over the page's top-left corner. The page leaves room for them and marks
	 * its top bars as the areas that drag the window. The Tedix OS page gets no
	 * access to this app or the computer; its sign-in lives in a session kept
	 * between launches.
	 */
	function createMainWindow(): void {
		const window = new BrowserWindow({
			...(savedBounds() ?? defaultBounds()),
			show: false,
			minWidth: 720,
			minHeight: 520,
			title: desktopName,
			titleBarStyle: "hiddenInset",
			// Centres the buttons in the page's 56 px top bar.
			trafficLightPosition: { x: 20, y: 20 },
			backgroundColor:
				windowState.restoring && !windowState.restoring.dark
					? "#fafafa"
					: "#0a0a0a",
		});
		windowState.mainWindow = window;
		// Coming back to the window looks for an update when the last look is
		// older than 15 minutes, like Hermes; the hourly look stays as it is.
		window.on("focus", () => {
			checkOnFocus();
		});
		// Closing the window leaves Tedix in the menu bar, with its runners;
		// only Quit ends the app.
		// Kept whenever it changes: an update or a quit can end the app before
		// the window gets to close.
		const keepBounds = () => {
			if (window.isDestroyed() || !window.isVisible() || window.isFullScreen())
				return;
			try {
				writeFileSync(windowFile(), JSON.stringify(window.getNormalBounds()));
			} catch (error) {
				log(`window: size not kept (${(error as Error).message})`);
			}
		};
		window.on("resized", keepBounds);
		window.on("moved", keepBounds);
		window.on("close", (event) => {
			keepBounds();
			if (windowState.quitting) return;
			event.preventDefault();
			if (window.isFullScreen()) {
				window.once("leave-full-screen", () => window.hide());
				window.setFullScreen(false);
			} else window.hide();
		});
		window.on("hide", updateDock);

		const view = new WebContentsView({
			webPreferences: {
				partition: "persist:tedix-os",
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		windowState.os = view;
		window.contentView.addChildView(view);
		if (process.platform === "darwin") {
			window.on("swipe", (_event, direction) => {
				if (view.webContents.isDestroyed()) return;
				const history = view.webContents.navigationHistory;
				if (direction === "left" && history.canGoBack()) history.goBack();
				if (direction === "right" && history.canGoForward())
					history.goForward();
			});
		}
		// The update entry, above the account row of the page's sidebar.
		const button = new WebContentsView({ webPreferences: localPage });
		setUpdateButton(button);
		button.setBackgroundColor("#00000000");
		button.setVisible(false);
		button.webContents.on("will-navigate", (event) => event.preventDefault());
		button.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		window.contentView.addChildView(button);
		void button.webContents.loadFile(join(root, "update.html"));
		const banner = new WebContentsView({ webPreferences: localPage });
		windowState.loginBanner = banner;
		banner.setVisible(false);
		banner.webContents.on("will-navigate", (event) => event.preventDefault());
		banner.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		window.contentView.addChildView(banner);
		void banner.webContents.loadFile(join(root, "login-banner.html"));
		const layout = () => {
			if (window.isDestroyed()) return;
			const { width, height } = window.getContentBounds();
			const { loginRecovery, loginRecovered } = loginRecoveryState();
			const bannerHeight =
				loginRecovery ||
				(loginRecovered && Date.now() - loginRecovered.at < 120_000)
					? 48
					: 0;
			banner.setVisible(bannerHeight > 0 && !restartingView?.getVisible());
			banner.setBounds({ x: 0, y: 0, width, height: bannerHeight });
			const page = {
				x: 0,
				y: bannerHeight,
				width,
				height: height - bannerHeight,
			};
			view.setBounds(page);
			windowState.settingsView?.setBounds(page);
			restartingView?.setBounds({ x: 0, y: 0, width, height });
			const { kind, place, text } = updateView();
			// The entry's place comes from the sidebar, or its own width in the
			// corner; until its page reports that width the corner uses a fair
			// guess, so a download shows from its first moment.
			const held =
				kind === "hidden"
					? ""
					: windowState.settingsView?.getVisible()
						? "Settings is open"
						: overlay.sidebarMoving
							? "the sidebar is moving"
							: "";
			const shown = kind !== "hidden" && !held;
			button.setVisible(shown);
			noteEntry(kind, text, place, held);
			if (!shown) return;
			const entry = 32;
			const spot = overlay.sidebarSpot;
			const fits =
				spot &&
				bannerHeight + spot.y + 8 + entry <= height &&
				spot.x + spot.width <= width;
			button.setBounds(
				place === "corner" || !spot || !fits
					? {
							x: 12,
							y: height - 12 - entry,
							width: Math.min(overlay.width || 240, width - 24),
							height: entry,
						}
					: place === "rail"
						? {
								x: spot.x + Math.round((spot.width - entry) / 2),
								y: bannerHeight + spot.y + 8,
								width: entry,
								height: entry,
							}
						: {
								x: spot.x,
								y: bannerHeight + spot.y + 8,
								width: spot.width,
								height: entry,
							},
			);
		};
		windowState.layoutMain = layout;
		layout();
		window.on("resize", layout);
		let sidebarTimer: ReturnType<typeof setInterval> | undefined;
		let recovery: ReturnType<typeof setTimeout> | undefined;
		const crashes: number[] = [];
		let lastPage: string | undefined;
		const fallbackPage = () => lastPage ?? `${osOrigin()}/chat`;
		let recoveryReason: string | undefined;
		let showingRecovery = false;
		const showRecovery = async () => {
			if (showingRecovery || !window.isVisible() || window.isMinimized())
				return;
			showingRecovery = true;
			try {
				while (
					recoveryReason &&
					!windowState.quitting &&
					!window.isDestroyed()
				) {
					const version = readyVersion();
					const buttons = ["Retry", "Open in browser", "Copy diagnostics"];
					if (version && updates.updateView().kind === "ready")
						buttons.push(`Install ${version}`);
					buttons.push("Cancel");
					const { response } = await dialog.showMessageBox(window, {
						type: "info",
						message: "Couldn’t open Tedix",
						detail: recoveryReason,
						buttons,
						cancelId: buttons.length - 1,
					});
					if (!recoveryReason || windowState.quitting || window.isDestroyed())
						return;
					if (response === 2) {
						clipboard.writeText(setupState().report.slice(0, 20_000));
						continue;
					}
					if (response === 0) {
						crashes.length = 0;
						recoveryReason = undefined;
						void view.webContents.loadURL(fallbackPage()).catch(() => {});
					} else if (response === 1) {
						void shell.openExternal(fallbackPage()).catch(() => {});
					} else if (
						response === 3 &&
						buttons.length === 5 &&
						readyVersion() === version
					) {
						void updates.applyUpdate();
					}
					return;
				}
			} finally {
				showingRecovery = false;
			}
		};
		window.on("show", showRecovery);
		window.on("restore", showRecovery);
		view.webContents.on(
			"did-fail-load",
			(_event, code, _description, url, main) => {
				if (!main || code === -3 || windowState.quitting || !isOsPage(url))
					return;
				lastPage ??= recoveryPage(url);
				recoveryReason = `The Tedix page couldn’t load (error ${code}). Check your connection and try again.`;
				void showRecovery();
			},
		);
		const refreshSidebar = () => {
			if (view.webContents.isDestroyed() || view.webContents.isCrashed())
				return;
			void findSidebar();
			void watchSidebar();
		};
		const resumeSidebar = () => {
			if (sidebarTimer || !window.isVisible() || window.isMinimized()) return;
			refreshSidebar();
			sidebarTimer = setInterval(refreshSidebar, 1000);
		};
		const pauseSidebar = () => {
			clearInterval(sidebarTimer);
			sidebarTimer = undefined;
		};
		window.on("show", resumeSidebar);
		window.on("restore", resumeSidebar);
		window.on("hide", pauseSidebar);
		window.on("minimize", pauseSidebar);
		window.once("closed", () => {
			pauseSidebar();
			clearTimeout(recovery);
		});
		// Reload only the OS page. A renderer failure must not restart runners.
		view.webContents.on("render-process-gone", (_event, { reason }) => {
			clearTimeout(recovery);
			if (
				windowState.quitting ||
				!["crashed", "oom", "killed", "abnormal-exit"].includes(reason)
			)
				return;
			const now = Date.now();
			while (crashes.length && now - crashes[0]! >= 60_000) crashes.shift();
			log(`OS renderer ended (${reason})`);
			if (crashes.length >= 3) {
				recoveryReason =
					"The Tedix window stopped responding repeatedly. Retry to reopen the page.";
				void showRecovery();
				return;
			}
			crashes.push(now);
			recovery = setTimeout(
				() => {
					const contents = view.webContents;
					if (
						windowState.quitting ||
						window.isDestroyed() ||
						contents.isDestroyed() ||
						!contents.isCrashed()
					)
						return;
					void contents.loadURL(fallbackPage()).catch(() => {});
				},
				500 * 2 ** (crashes.length - 1),
			);
		});

		// Editors and other sites belong in the browser, outside the OS view.
		view.webContents.setWindowOpenHandler(({ url }) => {
			if (url.startsWith("tedix:")) openAppLink(url);
			else if (refusesAppWindows(url)) void signIn();
			else if (isOsPage(url)) void view.webContents.loadURL(url);
			else if (/^https?:/.test(url)) void shell.openExternal(url);
			return { action: "deny" };
		});
		// The window takes the page's own background colour, so resizing and
		// loading do not flash another colour in light or dark.
		view.webContents.on("did-finish-load", () => {
			void view.webContents
				.executeJavaScript("getComputedStyle(document.body).backgroundColor")
				.then((colour: unknown) => {
					const rgb = String(colour).match(/\d+/g)?.slice(0, 3).map(Number);
					if (rgb?.length !== 3 || window.isDestroyed()) return;
					window.setBackgroundColor(
						`#${rgb.map((part) => part.toString(16).padStart(2, "0")).join("")}`,
					);
					setPageDark(rgb[0]! + rgb[1]! + rgb[2]! < 384);
					publishUpdate();
				})
				.catch(() => {});
		});
		view.webContents.setUserAgent(
			`${view.webContents.getUserAgent()} TedixDesktop/${app.getVersion()}`,
		);
		configureOsNavigation(view.webContents);
		// The main OS view has no desktop bridge. Use the existing settings view
		// to show the live checklist when someone opens the computer setup page.
		const openSetupChecklist = (url: string) => {
			if (isOsPage(url) && URL.parse(url)?.pathname === "/install")
				openSettings("coding-tools");
		};
		view.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
			if (!isMainFrame) return;
			if (!recoveryReason) lastPage = recoveryPage(url) ?? lastPage;
			openSetupChecklist(url);
			taskPageOpened(url);
		});
		// Page addresses without anything after `?` or `#`, to trace a sign-in.
		view.webContents.on("did-navigate", (_event, url, status) => {
			clearTrayCount();
			if (status >= 400 && isOsPage(url)) {
				lastPage ??= recoveryPage(url);
				recoveryReason = `Tedix couldn’t load the page (HTTP ${status}). Try again in a moment.`;
				void showRecovery();
			} else if (status < 400) {
				lastPage = recoveryPage(url) ?? lastPage;
				recoveryReason = undefined;
			}
			const page = URL.parse(url);
			log(`page: ${page?.host}${page?.pathname} (${status})`);
			// A new page has lost the room made for the update entry.
			restoreSidebarRoom();
			// Remembered so the next launch opens the same organization.
			if (page?.protocol === "https:" && isOsHost(page.host) && status < 400)
				if (settings().host !== page.host) saveSettings({ host: page.host });
			void readAppSignIn();
			if (status < 400) {
				openSetupChecklist(url);
				taskPageOpened(url);
			}
		});
		// After an update, the page that was open, behind "Restarting Tedix…"
		// until it has loaded.
		const page = windowState.restoring?.page;
		if (windowState.restoring) {
			void showRestarting(windowState.restoring.dark);
			view.webContents.once("did-finish-load", hideRestarting);
			view.webContents.once("did-fail-load", hideRestarting);
			setTimeout(hideRestarting, 20_000);
		}
		const start = page && isOsPage(page) ? page : `${osOrigin()}/chat`;
		// Any page loaded in the meantime, such as a sign-in, replaces it.
		view.webContents.on("did-start-navigation", (details) => {
			if (details.isMainFrame) windowState.osPageOnShow = undefined;
		});
		if (cloudWaits()) windowState.osPageOnShow = start;
		else void view.webContents.loadURL(start).catch(() => {});
		view.webContents.focus();
	}

	/**
	 * Settings: the Tedix OS Settings page, shown inside the main window — the
	 * same page the web shows, plus its This Mac and Agents sections, which
	 * appear only here where the app's bridge exists. Cmd+, opens it, and so
	 * does Settings… in the menu bar icon's menu; Escape or a link to another
	 * Tedix page goes back to it.
	 */
	function openSettings(section?: "this-mac" | "coding-tools"): void {
		if (!windowState.mainWindow || windowState.mainWindow.isDestroyed()) return;
		showMain();
		let view = windowState.settingsView;
		if (!view) {
			view = new WebContentsView({
				webPreferences: { ...localPage, partition: "persist:tedix-os" },
			});
			windowState.settingsView = view;
			const contents = view.webContents;
			configureOsNavigation(contents);
			contents.on("did-finish-load", () => {
				if (windowState.os && !windowState.os.webContents.isDestroyed())
					contents.setZoomLevel(windowState.os.webContents.getZoomLevel());
			});
			contents.on("before-input-event", (event, input) => {
				if (input.type === "keyDown" && input.key === "Escape") {
					event.preventDefault();
					closeSettings();
				}
			});
			contents.setWindowOpenHandler(({ url }) => {
				if (url.startsWith("tedix:")) openAppLink(url);
				else if (refusesAppWindows(url)) void signIn();
				else if (isOsPage(url)) void contents.loadURL(url);
				else if (/^https?:/.test(url)) void shell.openExternal(url);
				return { action: "deny" };
			});
			// Remembered so the next launch opens the same organization.
			contents.on("did-navigate", (_event, url, status) => {
				const page = URL.parse(url);
				if (page?.protocol === "https:" && isOsHost(page.host) && status < 400)
					if (settings().host !== page.host) saveSettings({ host: page.host });
				void readAppSignIn();
			});
			windowState.mainWindow.contentView.addChildView(view, 1);
		}
		const path = section ? `/account/settings/${section}` : "/account/settings";
		void view.webContents.loadURL(osPageUrl(path));
		view.setVisible(true);
		windowState.layoutMain();
		view.webContents.focus();
		void refresh();
		void refreshSetupAndResume();
		void readAppSignIn();
	}

	function closeSettings(): void {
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
			title: "Set up this Mac",
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			titleBarStyle: "hiddenInset",
			backgroundColor: windowColour(),
			webPreferences: localPage,
		});
		windowState.setupWindow = window;
		window.setMenuBarVisibility(false);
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

	function fromLocalPage(event: IpcMainInvokeEvent): BrowserWindow {
		if (
			windowState.settingsView &&
			event.sender === windowState.settingsView.webContents &&
			windowState.mainWindow
		)
			return windowState.mainWindow;
		const window = [windowState.setupWindow].find(
			(candidate) =>
				candidate &&
				!candidate.isDestroyed() &&
				event.sender === candidate.webContents,
		);
		if (!window) throw new Error("Not allowed");
		return window;
	}

	function zoomWindow(window: BaseWindow | undefined, step: number): void {
		if (!(window instanceof BrowserWindow) || window.isDestroyed()) return;
		if (window === getInputBar() || window === getQuestionWindow()) return;
		const main = window === windowState.mainWindow;
		// The main window has a native update overlay. The local window can host a workspace view.
		const view = main
			? windowState.os
			: window.contentView.children.findLast(
					(child): child is WebContentsView =>
						child instanceof WebContentsView && child.getVisible(),
				);
		const contents = view?.webContents ?? window.webContents;
		if (contents.isDestroyed()) return;
		// Local file pages otherwise share zoom with the update overlay and dialogs.
		if (!main) contents.setZoomMode("isolated");
		const level = step === 0 ? 0 : contents.getZoomLevel() + step;
		contents.setZoomLevel(level);
		if (!main) return;
		if (
			windowState.settingsView &&
			!windowState.settingsView.webContents.isDestroyed()
		)
			windowState.settingsView.webContents.setZoomLevel(level);
		void findSidebar();
	}

	function zoomItems(): MenuItemConstructorOptions[] {
		const item = (
			label: string,
			accelerator: string,
			step: number,
			visible = true,
		): MenuItemConstructorOptions => ({
			label,
			accelerator: `CmdOrCtrl+${accelerator}`,
			visible,
			acceleratorWorksWhenHidden: true,
			click: (_item, focused) => zoomWindow(focused, step),
		});
		return [
			item("Actual Size", "0", 0),
			item("Zoom In", "=", 0.5),
			item("Zoom Out", "-", -0.5),
			item("Zoom In", "Plus", 0.5, false),
			...(process.platform === "darwin"
				? [item("Zoom In", "Shift+=", 0.5, false)]
				: []),
			item("Actual Size", "num0", 0, false),
			item("Zoom In", "numadd", 0.5, false),
			item("Zoom Out", "numsub", -0.5, false),
		];
	}

	/** The address of a Tedix OS page in the organization open now. */
	function osPageUrl(path: string): string {
		const current = windowState.os
			? URL.parse(windowState.os.webContents.getURL())
			: undefined;
		const origin =
			current && isOsHost(current.host) ? current.origin : osOrigin();
		return `${origin}${path}`;
	}

	function configureOsNavigation(contents: Electron.WebContents): void {
		contents.setUserAgent(`${contents.getUserAgent()} TedixDesktopOAuth/1`);
		contents.on("will-navigate", (event, url) => {
			if (isDesktopOauthHandoff(url, contents.getURL())) {
				event.preventDefault();
				void shell.openExternal(url).then(
					() => log("provider consent: opened the default browser"),
					() => {
						log("provider consent: could not open the default browser");
						void tell(
							"Could not open your browser",
							"Try reconnecting the account again.",
						);
					},
				);
				return;
			}
			leaveOsForBrowser(event, url);
		});
		contents.on("will-redirect", leaveOsForBrowser);
	}

	function leaveOsForBrowser(event: Electron.Event, url: string): void {
		if (mainPageAllowed(url)) return;
		event.preventDefault();
		if (url.startsWith("tedix:")) openAppLink(url);
		else if (refusesAppWindows(url)) void signIn();
		else if (/^https?:/.test(url)) void shell.openExternal(url);
	}

	/** Shows a Tedix OS page in the Tedix window, in the organization open now. */
	async function openOsPage(path: string): Promise<void> {
		showMain();
		closeSettings();
		const view = windowState.os;
		if (!view || view.webContents.isDestroyed()) return;
		await view.webContents.loadURL(osPageUrl(path)).catch(() => {});
	}

	/** Sign-in pages that refuse to work inside an app window. */
	function refusesAppWindows(url: string): boolean {
		const host = URL.parse(url)?.hostname;
		return host === "accounts.google.com" || host === "appleid.apple.com";
	}

	return {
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
	};
}
