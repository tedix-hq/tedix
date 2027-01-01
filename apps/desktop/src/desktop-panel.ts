import { computer } from "./computer";
import {
	app,
	BrowserWindow,
	nativeTheme,
	Notification,
	powerMonitor,
} from "electron";
import type { Appearance, PanelState } from "./api";
import { desktopProtocol } from "./channel";
import type { createDesktopMenu } from "./desktop-menu";
import type { createDesktopUpdates } from "./desktop-updates";
import { tell, windowState } from "./desktop-window-state";
import { localClaudeConnection } from "./local-agent";
import { scanLocalModels } from "./local-model-scan";
import { bundledLocalAvailable } from "./local-service";
import { log } from "./log";
import { refreshLinkedMac } from "./machine-link";
import {
	askingNotifications,
	canNotify,
	macNotifications,
	wantNotifications,
} from "./mac-notifications";
import { browserNotice } from "./browser-notice";
import { isOsPage } from "./navigation";
import { runnerReadiness } from "./runner-readiness";
import {
	runnersLastFailure,
	runnersPaused,
	runnersProblem,
	runnersRetrying,
	runnersRunning,
	runnersStartedAt,
	runnersStarting,
} from "./runner-state";
import { loginRecoveryState } from "./setup-login-recovery";
import { settings } from "./setup-runtime";
import { appSignIn, setupState } from "./setup-state";
import { loadStatus, problemsSince, type Status, summary } from "./status";
import { showTaskNotice } from "./task-notice-view";
import {
	type TaskNotice,
	taskNoticeDestination,
	TaskNotifier,
	taskNoticeText,
} from "./task-notifications";
import { readyVersion } from "./update";
import { installAdvice } from "./update-install-location";

export type DesktopPanel = ReturnType<typeof createDesktopPanel>;

export function applyAppearance(mode: Appearance): void {
	nativeTheme.themeSource = mode;
}

/**
 * What Settings, Set up this Mac and the sign-in banner show: this Mac's
 * status, the notes the app's own actions leave there, and the app's state.
 * `publish` sends it to every open page; `refresh` reads the status again
 * first.
 */
export function createDesktopPanel({
	cloudWaits,
	openAppLink,
	openOsPage,
	updates,
	menu,
	getNewChatShortcut,
}: {
	cloudWaits: () => boolean;
	openAppLink: (link: string) => void;
	openOsPage: (path: string) => Promise<void>;
	updates: Pick<
		ReturnType<typeof createDesktopUpdates>,
		| "updateView"
		| "recordPanelUpdate"
		| "publishUpdate"
		| "cliOffer"
		| "lastCheck"
		| "lastCheckAt"
		| "failure"
		| "recordedAppFailure"
		| "fetchFailure"
		| "checkFailure"
	>;
	menu: () => Pick<
		ReturnType<typeof createDesktopMenu>,
		"refreshMenu" | "clearTrayCount" | "checkThisMac" | "loginBadge"
	>;
	getNewChatShortcut: () => PanelState["newChatShortcut"];
}) {
	let status: Status | undefined;
	/** Notes shown in Settings; the app's actions set them, `publish` sends them. */
	const notes: {
		lastOutput: string;
		helpNote: string;
		busy: boolean;
		localClaudeWorking: string | undefined;
		localClaudeError: string | undefined;
	} = {
		lastOutput: "",
		helpNote: "",
		busy: false,
		localClaudeWorking: undefined,
		localClaudeError: undefined,
	};

	// Setup and Settings can ask for the first CLI scan at the same time.
	let initialScan: Promise<Status> | undefined;
	async function loadedStatus(): Promise<Status> {
		if (status) return status;
		initialScan ??= loadStatus(cloudWaits()).finally(() => {
			initialScan = undefined;
		});
		const loaded = await initialScan;
		// An explicit refresh may already have supplied newer data.
		return (status ??= loaded);
	}

	async function state(): Promise<PanelState> {
		const localWorkspace = bundledLocalAvailable();
		const [loaded, connection, localModels] = await Promise.all([
			loadedStatus(),
			localWorkspace ? localClaudeConnection() : undefined,
			localWorkspace ? scanLocalModels() : [],
		]);
		// Sample the live runner state after the slow reads, so a publication
		// started before Resume cannot send the old pause/busy state afterwards.
		const current = status ?? loaded;
		const paused = runnersPaused();
		const running = runnersRunning();
		const starting = runnersStarting();
		// A stopped supervisor keeps the last run's problem: it says why.
		const runners =
			starting || running
				? problemsSince(
						current.runners,
						starting ? Number.POSITIVE_INFINITY : runnersStartedAt(),
					)
				: current.runners;
		const readiness = runnerReadiness({
			runners,
			paused,
			starting,
			running,
			retrying: runnersRetrying(),
			supervisorStartedAt: runnersStartedAt(),
			supervisorProblem: runnersProblem(),
			lastFailure: runnersLastFailure(),
			now: Date.now(),
		});
		const update = updates.updateView();
		updates.recordPanelUpdate(update);
		const taskPreference = settings().taskNotifications;
		return {
			status: { ...current, runners },
			setup: setupState(),
			summary: summary(current),
			lastOutput: notes.lastOutput,
			helpNote: notes.helpNote,
			busy: notes.busy,
			openAtLogin:
				process.platform === "darwin" && app.isPackaged
					? app.getLoginItemSettings().openAtLogin
					: undefined,
			newChatShortcut: getNewChatShortcut(),
			taskNotifications: taskPreference !== false,
			taskNotificationMode:
				taskPreference === false
					? "off"
					: taskPreference === "attention"
						? "attention"
						: "all",
			macNotifications: macNotifications(),
			askingNotifications: askingNotifications(),
			browserNotice: browserNotice() && {
				canOpenChat: Boolean(browserNotice()?.openChat),
			},
			app: {
				version: app.getVersion(),
				installAdvice: installAdvice(),
				paused,
				onBattery: powerMonitor.isOnBatteryPower(),
				running,
				runnerState: readiness.state,
				problem: readiness.problem,
				updateReady: readyVersion(),
				cliOffer: updates.cliOffer(),
				checked: updates.lastCheck,
				checkedAt: updates.lastCheckAt,
				updateFailure:
					updates.failure ?? updates.fetchFailure ?? updates.recordedAppFailure,
				updateCheckFailure: updates.checkFailure,
				update: { kind: update.kind, text: update.text },
				appearance: settings().appearance ?? "system",
				localWorkspace,
				localFolder: settings().localFolder,
				localClaude: connection
					? {
							connection,
							working: notes.localClaudeWorking,
							error: notes.localClaudeError,
						}
					: undefined,
				localModels,
			},
		};
	}

	async function publish(): Promise<void> {
		const desktopMenu = menu();
		desktopMenu.refreshMenu();
		const current = await state();
		for (const contents of [
			windowState.settingsView?.webContents,
			windowState.localSettings?.webContents,
			windowState.setupWindow?.webContents,
			windowState.loginBanner?.webContents,
		])
			if (contents && !contents.isDestroyed()) contents.send("state", current);
		const { needsSignIn } = loginRecoveryState();
		if (needsSignIn !== desktopMenu.loginBadge) {
			desktopMenu.loginBadge = needsSignIn;
			desktopMenu.clearTrayCount();
			if (needsSignIn && canNotify()) {
				const notification = new Notification({
					title: "Sign in again to Tedix",
					body: `Sign in again so this ${computer} can receive work.`,
				});
				notification.on("click", desktopMenu.checkThisMac);
				notification.show();
			}
		}
		windowState.layoutMain();
		updates.publishUpdate();
	}

	const taskNotifier = new TaskNotifier();
	// Keep shown notices alive for macOS, and let a newer result supersede a
	// notice even if the older result's organization lookup is still running.
	type PendingNotice = { close?: () => void; page?: string };
	const taskNotices = new Map<string, PendingNotice>();
	let closeInApp: (() => void) | undefined;

	function clearTaskNotice(key: string, pending: PendingNotice): void {
		if (taskNotices.get(key) !== pending) return;
		taskNotices.delete(key);
		pending.close?.();
	}

	function taskPageOpened(url: string): void {
		const page = URL.parse(url);
		if (!page) return;
		const address = `${page.origin}${page.pathname}`;
		for (const [key, pending] of taskNotices)
			if (pending.page === address) clearTaskNotice(key, pending);
	}

	function taskNeedsAttention(notice: TaskNotice): boolean {
		return notice.end === "needs-you" || notice.end === "failed";
	}

	function taskNoticesEnabled(notice: TaskNotice): boolean {
		const preference = settings().taskNotifications;
		return (
			preference !== false &&
			(preference !== "attention" || taskNeedsAttention(notice))
		);
	}

	async function presentTaskNotice(
		notice: TaskNotice,
		key: string,
		pending: PendingNotice,
	): Promise<void> {
		const destination = await taskNoticeDestination(notice, desktopProtocol);
		if (taskNotices.get(key) !== pending) return;
		const focused = BrowserWindow.getFocusedWindow();
		if (
			!taskNoticesEnabled(notice) ||
			(focused ? !taskNeedsAttention(notice) : !canNotify())
		)
			return clearTaskNotice(key, pending);
		pending.page = destination?.page;
		const dismiss = () => clearTaskNotice(key, pending);
		const open = async () => {
			if (taskNotices.get(key) !== pending) return;
			dismiss();
			if (destination) return openAppLink(destination.link);
			if (focused) return openOsPage("/work");
			const response = await tell(
				"Could not open this task directly",
				"You can look for it in Work.",
				["Open Work", "Cancel"],
			);
			if (response === 0) await openOsPage("/work");
		};
		const onOpen = () =>
			void open().catch((error: unknown) =>
				log(`task notice could not open: ${String(error)}`),
			);
		const text = taskNoticeText(notice);
		log(`task notice: ${notice.itemId} ${notice.end}`);
		if (focused) {
			if (
				focused === windowState.mainWindow &&
				!windowState.settingsView?.getVisible()
			) {
				const url = URL.parse(windowState.os?.webContents.getURL() ?? "");
				if (url && destination?.page === `${url.origin}${url.pathname}`)
					return dismiss();
			}
			closeInApp?.();
			const close = showTaskNotice(
				focused,
				text,
				destination ? "Open task" : "Open Work",
				onOpen,
				dismiss,
			);
			closeInApp = dismiss;
			pending.close = () => {
				if (closeInApp === dismiss) closeInApp = undefined;
				close();
			};
			return;
		}
		const notification = new Notification(text);
		pending.close = () => notification.close();
		notification.on("click", onOpen);
		notification.on("close", dismiss);
		notification.show();
	}

	/**
	 * Tells the person when a task this app saw running on this Mac ends. Runs
	 * still end quietly while notifications are off.
	 */
	function noticeTaskEnds(current: Status): void {
		// The first task on this Mac is the moment to ask about notifications.
		if (current.activeTasks.length && settings().taskNotifications !== false)
			wantNotifications();
		for (const notice of taskNotifier.observe(current.activeTasks)) {
			const key = JSON.stringify([notice.organization, notice.itemId]);
			const previous = taskNotices.get(key);
			if (previous) clearTaskNotice(key, previous);
			if (!taskNoticesEnabled(notice)) continue;
			const pending: PendingNotice = {};
			taskNotices.set(key, pending);
			void presentTaskNotice(notice, key, pending).catch((error: unknown) => {
				clearTaskNotice(key, pending);
				log(`task notice could not be shown: ${String(error)}`);
			});
		}
	}

	let deviceRead: { origin: string; at: number } | undefined;
	async function refresh(linkChanged = false): Promise<void> {
		status = await loadStatus(cloudWaits());
		noticeTaskEnds(status);
		const contents = windowState.os?.webContents;
		const url = contents && !contents.isDestroyed() ? contents.getURL() : "";
		if (
			contents &&
			isOsPage(url) &&
			(linkChanged || appSignIn.state === "in")
		) {
			const origin = new URL(url).origin;
			const now = Date.now();
			if (
				linkChanged ||
				origin !== deviceRead?.origin ||
				now - deviceRead.at >= 60_000
			) {
				const read = { origin, at: now };
				deviceRead = read;
				await refreshLinkedMac(async (script) => {
					const answer = await contents.executeJavaScript(script);
					if (
						read === deviceRead &&
						!contents.isDestroyed() &&
						URL.parse(contents.getURL())?.origin === origin
					)
						return answer;
				}).catch(() => {});
			}
		}
		await publish();
	}

	return {
		notes,
		get status() {
			return status;
		},
		loadedStatus,
		state,
		publish,
		refresh,
		taskPageOpened,
	};
}
