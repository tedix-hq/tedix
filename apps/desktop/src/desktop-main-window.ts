import { join } from "node:path";
import { desktopUserAgent } from "./channel";
import {
	app,
	clipboard,
	dialog,
	shell,
	type WebPreferences,
	WebContentsView,
} from "electron";
import {
	attachMainOsView,
	createMainWindowShell,
	guardLocalViewNavigation,
} from "./desktop-main-window-helpers";
import type { createRestartOverlay } from "./desktop-restart-overlay";
import type { createDesktopUpdates } from "./desktop-updates";
import { emailSignIns } from "./desktop-sign-in-state";
import type { createWindowNavigation } from "./desktop-window-navigation";
import { osOrigin, windowState } from "./desktop-window-state";
import { log } from "./log";
import { askingNotifications } from "./mac-notifications";
import {
	isOsHost,
	isOsPage,
	recoveryPage,
	reopenableOsPage,
} from "./navigation";
import { loginRecoveryState } from "./setup-login-recovery";
import { saveSettings, settings } from "./setup-runtime";
import { setupState } from "./setup-state";
import { readyVersion } from "./update";

const HANG_GRACE_MS = 10_000;
const HANG_RETRY_INTERVAL_MS = 60_000;
const OS_START_GRACE_MS = 20_000;

export type MainWindowUpdates = Pick<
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

/**
 * Creates the main window, with the Tedix OS page behind the local update and
 * recovery views. The OS page has no desktop bridge.
 */
export function createMainWindow({
	root,
	openMacVoice,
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
}: {
	root: string;
	localPage: WebPreferences;
	openMacVoice?: () => void;
	cloudWaits: () => boolean;
	updateDock: () => void;
	clearTrayCount: () => void;
	readAppSignIn: () => Promise<void>;
	taskPageOpened: (url: string) => void;
	openSetupChecklist: (url: string) => void;
	navigation: ReturnType<typeof createWindowNavigation>;
	restartOverlay: ReturnType<typeof createRestartOverlay>;
	updates: MainWindowUpdates;
}): void {
	const { showRestarting, hideRestarting } = restartOverlay;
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

	const window = createMainWindowShell(checkOnFocus, updateDock);
	const view = attachMainOsView(window);
	// Entries beside the page load without taking the keyboard from it.
	const quietPage = { ...localPage, focusOnNavigation: false };
	// The update entry, above the account row of the page's sidebar.
	const button = new WebContentsView({ webPreferences: quietPage });
	setUpdateButton(button);
	button.setBackgroundColor("#00000000");
	button.setVisible(false);
	guardLocalViewNavigation(button.webContents);
	window.contentView.addChildView(button);
	void button.webContents.loadFile(join(root, "update.html"));
	const launcher =
		process.platform === "darwin" && openMacVoice
			? new WebContentsView({
					webPreferences: {
						sandbox: true,
						contextIsolation: true,
						nodeIntegration: false,
						focusOnNavigation: false,
						preload: join(root, "out", "mac-assist-preload.cjs"),
					},
				})
			: undefined;
	if (launcher && openMacVoice) {
		launcher.setBackgroundColor("#00000000");
		launcher.setVisible(false);
		guardLocalViewNavigation(launcher.webContents);
		launcher.webContents.ipc.on("mac-assist:launch", (event) => {
			if (event.senderFrame === launcher.webContents.mainFrame) openMacVoice();
		});
		window.contentView.addChildView(launcher);
		void launcher.webContents.loadFile(join(root, "mac-launch.html"));
		window.once("closed", () => {
			if (!launcher.webContents.isDestroyed()) launcher.webContents.close();
		});
	}
	const banner = new WebContentsView({ webPreferences: quietPage });
	windowState.loginBanner = banner;
	banner.setVisible(false);
	guardLocalViewNavigation(banner.webContents);
	window.contentView.addChildView(banner);
	void banner.webContents.loadFile(join(root, "login-banner.html"));
	const layout = () => {
		if (window.isDestroyed()) return;
		const { width, height } = window.getContentBounds();
		const { loginRecovery, loginRecovered } = loginRecoveryState();
		const bannerHeight =
			loginRecovery ||
			(loginRecovered && Date.now() - loginRecovered.at < 120_000) ||
			askingNotifications()
				? 48
				: 0;
		banner.setVisible(bannerHeight > 0 && !restartOverlay.view?.getVisible());
		banner.setBounds({ x: 0, y: 0, width, height: bannerHeight });
		const page = {
			x: 0,
			y: bannerHeight,
			width,
			height: height - bannerHeight,
		};
		view.setBounds(page);
		windowState.settingsView?.setBounds(page);
		restartOverlay.view?.setBounds({ x: 0, y: 0, width, height });
		const { kind, place, text } = updateView();
		// The entry's place comes from the sidebar, or its own width in the
		// corner; until its page reports that width the corner uses a fair
		// guess, so a download shows from its first moment.
		const held =
			kind === "hidden"
				? ""
				: windowState.settingsView?.getVisible()
					? "Settings is open"
					: overlay.presenting
						? "slides are presented"
						: overlay.sidebarMoving
							? "the sidebar is moving"
							: "";
		const shown = kind !== "hidden" && !held;
		if (launcher) {
			const slot = overlay.sidebarSpot;
			const rail = slot?.rail;
			const w = slot ? (rail ? 32 : slot.width) : 144;
			launcher.setVisible(
				!windowState.settingsView?.getVisible() &&
					!overlay.sidebarMoving &&
					!overlay.presenting &&
					!restartOverlay.view?.getVisible(),
			);
			launcher.setBounds({
				x: slot ? slot.x + Math.round((slot.width - w) / 2) : 12,
				y: slot
					? bannerHeight + slot.y + 8 + (shown ? 40 : 0)
					: height - 44 - (shown ? 40 : 0),
				width: w,
				height: 32,
			});
		}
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
	const contents = view.webContents;
	let sidebarTimer: ReturnType<typeof setInterval> | undefined;
	let crashTimer: ReturnType<typeof setTimeout> | undefined;
	let startupCheck: ReturnType<typeof setTimeout> | undefined;
	const crashes: number[] = [];
	let lastPage: string | undefined;
	const fallbackPage = () => lastPage ?? `${osOrigin()}/chat`;
	let recoveryReason: string | undefined;
	type Hang = {
		timer?: ReturnType<typeof setTimeout>;
		showChoices?: boolean;
		dialog?: AbortController;
	};
	let hang: Hang | undefined;
	let retryingHang = false;
	let nextHangRetry = 0;
	const canRecover = () =>
		!windowState.quitting && !window.isDestroyed() && !contents.isDestroyed();
	const isVisible = () => window.isVisible() && !window.isMinimized();
	const clearHang = () => {
		clearTimeout(hang?.timer);
		const active = hang;
		hang = undefined;
		active?.dialog?.abort();
	};
	const waitForResponse = (active: Hang) => {
		active.showChoices = false;
		active.timer = setTimeout(() => {
			active.timer = undefined;
			if (!canRecover() || contents.isCrashed()) return;
			active.showChoices = true;
			void showRecovery();
		}, HANG_GRACE_MS);
	};
	let showingRecovery = false;
	const showRecovery = async () => {
		if (showingRecovery || !canRecover() || !isVisible()) return;
		showingRecovery = true;
		try {
			while (canRecover()) {
				const active = hang?.showChoices ? hang : undefined;
				if (!active && (hang || !recoveryReason)) return;
				if (active && !isVisible()) return;
				const canRetry =
					!active || (!retryingHang && Date.now() >= nextHangRetry);
				const version = readyVersion();
				const install =
					!active && version && updates.updateView().kind === "ready"
						? `Install ${version}`
						: undefined;
				const buttons = [
					...(canRetry ? ["Retry"] : []),
					"Open in browser",
					"Copy diagnostics",
				];
				if (install) buttons.push(install);
				buttons.push("Cancel");
				const controller = active && new AbortController();
				if (active) active.dialog = controller;
				const { response } = await dialog.showMessageBox(window, {
					type: "info",
					message: active ? "Tedix isn’t responding" : "Couldn’t open Tedix",
					detail: active
						? canRetry
							? "Retry to reload the Tedix page."
							: "You can open the Tedix page in your browser."
						: recoveryReason,
					buttons,
					cancelId: buttons.length - 1,
					signal: controller?.signal,
				});
				if (!canRecover()) return;
				if (controller?.signal.aborted) continue;
				if (active) {
					active.dialog = undefined;
					if (!isVisible() || contents.isCrashed()) return;
				} else {
					if (hang) continue;
					if (!recoveryReason) return;
				}
				const choice = buttons[response];
				if (choice === "Copy diagnostics") {
					clipboard.writeText(setupState().report.slice(0, 20_000));
					continue;
				}
				if (choice === "Retry" && active) {
					recoveryReason = undefined;
					nextHangRetry = Date.now() + HANG_RETRY_INTERVAL_MS;
					retryingHang = true;
					waitForResponse(active);
					void contents.loadURL(fallbackPage()).then(
						() => {
							retryingHang = false;
							if (hang === active) clearHang();
						},
						() => {
							retryingHang = false;
						},
					);
				} else if (choice === "Retry") {
					crashes.length = 0;
					recoveryReason = undefined;
					void contents.loadURL(fallbackPage()).catch(() => {});
				} else if (choice === "Open in browser") {
					void shell.openExternal(fallbackPage()).catch(() => {});
				} else if (
					install &&
					choice === install &&
					readyVersion() === version
				) {
					void updates.applyUpdate();
				} else if (active) {
					active.showChoices = false;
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
			if (
				hang ||
				!main ||
				code === -3 ||
				windowState.quitting ||
				!isOsPage(url)
			)
				return;
			lastPage ??= recoveryPage(url);
			recoveryReason = `The Tedix page couldn’t load (error ${code}). Check your connection and try again.`;
			void showRecovery();
		},
	);
	const refreshSidebar = () => {
		if (hang || contents.isDestroyed() || contents.isCrashed()) return;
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
	const presents = (on: boolean) => {
		overlay.presenting = on;
		layout();
	};
	contents.on("enter-html-full-screen", () => presents(true));
	contents.on("leave-html-full-screen", () => presents(false));
	window.on("show", resumeSidebar);
	window.on("restore", resumeSidebar);
	window.on("hide", pauseSidebar);
	window.on("minimize", pauseSidebar);
	const clearCrashTimer = () => {
		clearTimeout(crashTimer);
		crashTimer = undefined;
	};
	const clearStartupCheck = () => {
		clearTimeout(startupCheck);
		startupCheck = undefined;
	};
	const stopRecovery = () => {
		pauseSidebar();
		clearHang();
		clearCrashTimer();
		clearStartupCheck();
	};
	window.once("closed", stopRecovery);
	contents.once("destroyed", stopRecovery);
	contents.on("unresponsive", () => {
		if (hang || !canRecover() || contents.isCrashed()) return;
		log("OS page became unresponsive");
		hang = {};
		waitForResponse(hang);
	});
	contents.on("responsive", () => {
		if (hang) log("OS page responded again");
		clearHang();
	});
	// Reload only the OS page. A renderer failure must not restart runners.
	contents.on("render-process-gone", (_event, { reason }) => {
		clearHang();
		clearStartupCheck();
		if (
			!canRecover() ||
			!["crashed", "oom", "killed", "abnormal-exit"].includes(reason)
		) {
			clearCrashTimer();
			return;
		}
		if (crashTimer) return;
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
		crashTimer = setTimeout(
			() => {
				crashTimer = undefined;
				if (!canRecover() || !contents.isCrashed()) return;
				void contents.loadURL(fallbackPage()).catch(() => {});
			},
			500 * 2 ** (crashes.length - 1),
		);
	});

	navigation.configureWindowOpen(view.webContents);
	// A successful navigation can still leave the OS document at its boot
	// screen (or empty) if its client never mounts. Do not silently reload it.
	contents.on("did-finish-load", () => {
		clearStartupCheck();
		if (!canRecover() || recoveryReason || !reopenableOsPage(contents.getURL()))
			return;
		const check = setTimeout(async () => {
			if (!canRecover() || hang || contents.isCrashed()) return;
			const stillOpening = await contents
				.executeJavaScriptInIsolatedWorld(102, [
					{
						code: `(() => {
							const root = document.getElementById("root");
							return !!root && (!root.firstElementChild || root.firstElementChild.id === "os-opening");
						})()`,
					},
				])
				.catch(() => false);
			if (
				startupCheck !== check ||
				!canRecover() ||
				hang ||
				recoveryReason ||
				!stillOpening
			)
				return;
			lastPage = reopenableOsPage(contents.getURL()) ?? lastPage;
			log("OS document loaded but did not start");
			recoveryReason =
				"The Tedix page loaded but didn’t start. Retry to reopen it.";
			void showRecovery();
		}, OS_START_GRACE_MS);
		startupCheck = check;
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
		desktopUserAgent(view.webContents.getUserAgent(), app.getVersion()),
	);
	navigation.configureOsNavigation(view.webContents);
	function rememberPage(url: string, host?: string): void {
		if (windowState.quitting) return;
		const lastOsPage = reopenableOsPage(url);
		if (!lastOsPage && !host) return;
		const saved = settings();
		const change = {
			host: host ?? saved.host,
			lastOsPage: lastOsPage ?? saved.lastOsPage,
		};
		if (change.host !== saved.host || change.lastOsPage !== saved.lastOsPage)
			saveSettings(change);
	}
	view.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
		if (!isMainFrame) return;
		emailSignIns.opened(url);
		if (!recoveryReason) {
			lastPage = recoveryPage(url) ?? lastPage;
			rememberPage(url);
		}
		openSetupChecklist(url);
		taskPageOpened(url);
	});
	// Page addresses without anything after `?` or `#`, to trace a sign-in.
	view.webContents.on("did-navigate", (_event, url, status) => {
		emailSignIns.opened(url);
		clearTrayCount();
		if (status >= 400 && !hang && isOsPage(url)) {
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
		// Remember the organization and its page together.
		if (status < 400 && page?.protocol === "https:" && isOsHost(page.host))
			rememberPage(url, page.host);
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
	const origin = osOrigin();
	const savedPage = reopenableOsPage(settings().lastOsPage ?? "");
	const start =
		page && isOsPage(page)
			? page
			: savedPage && URL.parse(savedPage)?.origin === origin
				? savedPage
				: `${origin}/chat`;
	// Any page loaded in the meantime, such as a sign-in, replaces it.
	view.webContents.on("did-start-navigation", (details) => {
		if (!details.isMainFrame) return;
		windowState.osPageOnShow = undefined;
		if (!details.isSameDocument) clearStartupCheck();
	});
	if (cloudWaits()) windowState.osPageOnShow = start;
	else void view.webContents.loadURL(start).catch(() => {});
	view.webContents.focus();
}
