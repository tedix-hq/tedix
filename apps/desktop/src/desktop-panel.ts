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
import { setupState } from "./setup";
import { loadStatus, type Status, summary } from "./status";
import {
	taskNoticeLink,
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
	updates,
	menu,
}: {
	cloudWaits: () => boolean;
	openAppLink: (link: string) => void;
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
	};
}
