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
import { tell, windowState } from "./desktop-windows";
import { localClaudeConnection } from "./local-agent";
import { scanLocalModels } from "./local-model-scan";
import { bundledLocalAvailable } from "./local-service";
import { log } from "./log";
import { runnersPaused, runnersProblem, runnersRunning } from "./runners";
import { loginRecoveryState } from "./setup-login-recovery";
import { settings } from "./setup-runtime";
import { setupState } from "./setup-state";
import { loadStatus, type Status, summary } from "./status";
import {
	type TaskNotice,
	taskNoticeDestination,
	TaskNotifier,
	taskNoticeText,
} from "./task-notifications";
import { installAdvice, readyVersion } from "./update";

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
		| "fetchFailure"
	>;
	menu: () => Pick<
		ReturnType<typeof createDesktopMenu>,
		"refreshMenu" | "clearTrayCount" | "checkThisMac" | "loginBadge"
	>;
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

	async function loadedStatus(): Promise<Status> {
		status ??= await loadStatus(cloudWaits());
		return status;
	}

	async function state(): Promise<PanelState> {
		const current = await loadedStatus();
		const update = updates.updateView();
		updates.recordPanelUpdate(update);
		const localWorkspace = bundledLocalAvailable();
		return {
			status: current,
			setup: setupState(),
			summary: summary(current),
			lastOutput: notes.lastOutput,
			helpNote: notes.helpNote,
			busy: notes.busy,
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
				cliOffer: updates.cliOffer(),
				checked: updates.lastCheck,
				checkedAt: updates.lastCheckAt,
				updateFailure: updates.failure ?? updates.fetchFailure,
				update: { kind: update.kind, text: update.text },
				appearance: settings().appearance ?? "system",
				localWorkspace,
				localClaude: localWorkspace
					? {
							connection: await localClaudeConnection(),
							working: notes.localClaudeWorking,
							error: notes.localClaudeError,
						}
					: undefined,
				localModels: localWorkspace ? await scanLocalModels() : [],
			},
		};
	}

	async function publish(): Promise<void> {
		const desktopMenu = menu();
		desktopMenu.refreshMenu();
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
			desktopMenu.clearTrayCount();
			if (needsSignIn && Notification.isSupported()) {
				const notification = new Notification({
					title: "Sign in again to Tedix",
					body: "Tedix can’t run tasks until you sign in again.",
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
	type PendingNotice = { notification?: Notification; page?: string };
	const taskNotices = new Map<string, PendingNotice>();

	function clearTaskNotice(key: string, pending: PendingNotice): void {
		if (taskNotices.get(key) !== pending) return;
		taskNotices.delete(key);
		pending.notification?.close();
	}

	function taskPageOpened(url: string): void {
		const page = URL.parse(url);
		if (!page) return;
		const address = `${page.origin}${page.pathname}`;
		for (const [key, pending] of taskNotices)
			if (pending.page === address) clearTaskNotice(key, pending);
	}

	function canShowTaskNotice(): boolean {
		return (
			settings().taskNotifications !== false &&
			Notification.isSupported() &&
			!BrowserWindow.getFocusedWindow()
		);
	}

	async function presentTaskNotice(
		notice: TaskNotice,
		key: string,
		pending: PendingNotice,
	): Promise<void> {
		const destination = await taskNoticeDestination(notice, desktopProtocol);
		if (taskNotices.get(key) !== pending) return;
		if (!canShowTaskNotice()) return clearTaskNotice(key, pending);

		log(`task notice: ${notice.itemId} ${notice.end}`);
		const notification = new Notification(taskNoticeText(notice));
		pending.notification = notification;
		pending.page = destination?.page;
		notification.on("click", async () => {
			if (taskNotices.get(key) !== pending) return;
			clearTaskNotice(key, pending);
			if (destination) return openAppLink(destination.link);
			const response = await tell(
				"Could not open this task directly",
				"You can look for it in Work.",
				["Open Work", "Cancel"],
			);
			if (response === 0) await openOsPage("/work");
		});
		notification.on("close", () => clearTaskNotice(key, pending));
		notification.show();
	}

	/**
	 * Tells the person when a task this app saw running on this Mac ends. Runs
	 * still end quietly while the switch is off or a Tedix window has focus.
	 */
	function noticeTaskEnds(current: Status): void {
		for (const notice of taskNotifier.observe(current.activeTasks)) {
			const key = JSON.stringify([notice.organization, notice.itemId]);
			const previous = taskNotices.get(key);
			if (previous) clearTaskNotice(key, previous);
			if (!canShowTaskNotice()) continue;
			const pending: PendingNotice = {};
			taskNotices.set(key, pending);
			void presentTaskNotice(notice, key, pending).catch((error: unknown) => {
				clearTaskNotice(key, pending);
				log(`task notice could not be shown: ${String(error)}`);
			});
		}
	}

	async function refresh(): Promise<void> {
		status = await loadStatus(cloudWaits());
		noticeTaskEnds(status);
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
