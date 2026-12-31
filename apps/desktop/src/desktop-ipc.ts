import { app, clipboard, dialog, ipcMain, shell } from "electron";
import type { PanelAction, PanelLink, RunnerField } from "./api";
import {
	browserPerson,
	browserPermissions,
} from "./desktop-browser-permissions";
import { isolatedDesktop } from "./channel";
import { goBackCli } from "./cli";
import type { DesktopInputBar } from "./desktop-input-bar";
import { applyAppearance, type DesktopPanel } from "./desktop-panel";
import type { DesktopRunners } from "./desktop-runners";
import { registerDesktopSetupIpc, saveClaudePlugin } from "./desktop-setup-ipc";
import type { createDesktopUpdates } from "./desktop-updates";
import type { fromLocalPage } from "./desktop-window-preload";
import { tell, windowState } from "./desktop-window-state";
import type { createDesktopWindows } from "./desktop-windows";
import { desktopAppPath } from "./harness-target";
import { openLocalTedix, pickLocalFolder } from "./local-mode";
import { scanLocalModels } from "./local-model-scan";
import { openSignInWindow } from "./sign-in-window";
import { bundledLocalAvailable } from "./local-service";
import { log } from "./log";
import { browserNotice, setBrowserNotice } from "./browser-notice";
import { answerNotifications } from "./mac-notifications";
import { setRunnerField } from "./runners-file";
import { saveSettings } from "./setup-runtime";
import { setupState } from "./setup-state";
import { configDir } from "./shell";
import { t3DownloadUrl } from "./t3-target";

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

/**
 * What the app's own pages (Settings, Set up this Mac, the sign-in banner
 * and the input bar) may ask the app to do. Each handler checks which page
 * asked; the Tedix OS page has none of these.
 */
export function registerDesktopIpc({
	root,
	panel,
	runners,
	inputBar,
	macVoice,
	windows,
	updates,
	signIn,
	getHelp,
	clearTrayCount,
}: {
	root: string;
	panel: DesktopPanel;
	runners: DesktopRunners;
	inputBar: DesktopInputBar;
	macVoice?: { open: () => void };
	windows: Pick<
		ReturnType<typeof createDesktopWindows>,
		"backToSetup" | "closeSettings" | "openOsPage" | "openSetup" | "showMain"
	> & { fromLocalPage: typeof fromLocalPage };
	updates: Pick<
		ReturnType<typeof createDesktopUpdates>,
		"applyUpdate" | "checkForUpdates"
	>;
	signIn: () => Promise<void>;
	getHelp: () => Promise<void>;
	clearTrayCount: () => void;
}): void {
	const { notes, publish, refresh } = panel;
	const {
		backToSetup,
		closeSettings,
		fromLocalPage,
		openOsPage,
		openSetup,
		showMain,
	} = windows;

	registerDesktopSetupIpc({ panel, runners, fromLocalPage, signIn });
	ipcMain.handle("state", (event) => {
		if (event.sender !== windowState.loginBanner?.webContents)
			fromLocalPage(event);
		return panel.state();
	});
	ipcMain.handle(
		"set",
		async (event, index: number, key: RunnerField, value: unknown) => {
			fromLocalPage(event);
			if (isolatedDesktop || !Number.isInteger(index)) return;
			switch (key) {
				case "enabled":
					if (typeof value !== "boolean") return;
					break;
				case "machineName": {
					if (typeof value !== "string") return;
					// The supervisor trims the name before checking its length.
					const length = value.trim().length;
					if (length < 1 || length > 100) return;
					break;
				}
				case "machineWriteMode":
					if (value !== "allow" && value !== "off") return;
					break;
				default:
					return;
			}
			// Switching a tool off stops its tasks: ask first.
			const status = panel.status;
			const runner = status?.runners.find((row) => row.index === index);
			const runs =
				status?.activeTasks.filter((task) => task.executor === runner?.executor)
					.length ?? 0;
			if (
				key === "enabled" &&
				value === false &&
				!(await runners.agreeToStop("Switch off", runs))
			)
				return refresh();
			try {
				setRunnerField(index, key, value);
			} catch (error) {
				notes.lastOutput =
					error instanceof Error ? error.message : String(error);
				log(
					`runners: ${key} for runner ${index} not saved: ${notes.lastOutput}`,
				);
				return refresh();
			}
			if (key === "enabled") runners.matchOpenAtLogin();
			// The supervisor reads the file on its next check and starts or
			// stops only this runner; machine tools pick up a new name or
			// write setting once idle. Nothing else restarts.
			notes.lastOutput = "";
			await runners.startRunnersIfStopped();
			await refresh();
		},
	);
	ipcMain.handle("action", async (event, name: PanelAction) => {
		const asking = fromLocalPage(event);
		if (name === "save-claude-plugin") return saveClaudePlugin(root, asking);
		if (name === "get-help") return getHelp();
		if (name === "restart") return runners.restartRunners(true);
		if (name === "pause") return runners.pauseAsked();
		if (name === "cli-back") return void goBackCli();
		if (name === "setup-window") return openSetup();
		if (name === "check-updates") return updates.checkForUpdates(true, true);
		if (name === "apply-update") return updates.applyUpdate();
		if (name === "local-workspace") {
			closeSettings();
			return openLocalTedix([], backToSetup);
		}
		if (name === "check-local-models") {
			await scanLocalModels(true);
			return void refresh();
		}
		if (name === "start-local-workspace" || name === "start-local-cloudflare") {
			if (
				event.sender !== windowState.setupWindow?.webContents ||
				!bundledLocalAvailable()
			)
				return;
			// Trying it on this Mac goes straight to the folder picker, over
			// this window. Cancel keeps the person where they were.
			if (name === "start-local-workspace") {
				const setup = windowState.setupWindow;
				const picked = await pickLocalFolder(setup);
				if (picked === "cancelled" || setup !== windowState.setupWindow) return;
				if (!picked) {
					await dialog.showMessageBox(setup, {
						message:
							"The folder picker didn’t open. Try choosing a folder again.",
					});
					return;
				}
			}
			// The Cloud window waits until asked for, at this start and the
			// next ones.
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
		if (name === "local-model") {
			closeSettings();
			return openLocalTedix([], backToSetup, "chat");
		}
		if (name === "open-logs") return void shell.openPath(configDir());
		if (name === "open-runners") return void openOsPage("/computers");
		if (name === "close-settings") return closeSettings(true);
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
		if (typeof path === "string" && path.startsWith("/")) void openOsPage(path);
	});
	ipcMain.handle("restart-runner", (event, index: unknown) => {
		fromLocalPage(event);
		if (Number.isInteger(index)) return runners.restartRunner(index as number);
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
	// Opens the app's own window and answers nothing: the person picks and
	// starts there. Only a real click counts, as this also serves Tedix OS.
	ipcMain.handle("sign-ins-open", async (event) => {
		const window = fromLocalPage(event);
		if (
			event.senderFrame === event.sender.mainFrame &&
			(await event.sender.executeJavaScriptInIsolatedWorld(102, [
				{ code: "navigator.userActivation.isActive" },
			]))
		)
			openSignInWindow(window);
	});
	ipcMain.handle("browser-permissions", async (event, id: unknown) => {
		fromLocalPage(event);
		const person = await browserPerson(windowState);
		if (!person) return [];
		if (typeof id === "string") browserPermissions.remove(person, id);
		return browserPermissions.list(person);
	});
	ipcMain.handle("machine-tools-pause", (event, paused: unknown) => {
		fromLocalPage(event);
		return runners.pauseMachineTools(paused === true);
	});
	ipcMain.handle("task-notifications", (event, on: unknown) => {
		fromLocalPage(event);
		if (on !== true && on !== false && on !== "attention") return;
		saveSettings({ taskNotifications: on });
		if (on === false) clearTrayCount();
		return publish();
	});
	ipcMain.handle("mac-notifications", (event, on: unknown) => {
		if (event.sender !== windowState.loginBanner?.webContents)
			fromLocalPage(event);
		if (typeof on !== "boolean") return;
		answerNotifications(on);
		return publish();
	});
	ipcMain.handle("browser-notice-close", (event, open: unknown) => {
		if (event.sender !== windowState.loginBanner?.webContents)
			fromLocalPage(event);
		const notice = browserNotice();
		setBrowserNotice(undefined);
		if (open === true) notice?.openChat?.();
		return publish();
	});

	// Only the input bar may start a chat from it.
	const fromInputBar = (event: { sender: Electron.WebContents }) =>
		event.sender === inputBar.window?.webContents;
	ipcMain.handle("new-chat", (event, text: unknown) => {
		if (!fromInputBar(event)) throw new Error("Not allowed");
		if (typeof text === "string" && text.trim())
			return inputBar.newChat(text.trim().slice(0, 20_000));
	});
	ipcMain.handle("open-local-chat", (event) => {
		if (!fromInputBar(event)) throw new Error("Not allowed");
		inputBar.window?.hide();
		openLocalTedix([], undefined, "chat");
	});
	ipcMain.handle("mac-voice-launcher", (event, open: unknown) => {
		if (!fromInputBar(event) || event.senderFrame !== event.sender.mainFrame)
			throw new Error("Not allowed");
		if (!macVoice || process.platform !== "darwin") return false;
		if (open === true) {
			inputBar.window?.hide();
			macVoice.open();
		}
		return true;
	});
	ipcMain.handle("input-close", (event) => {
		if (!fromInputBar(event)) throw new Error("Not allowed");
		inputBar.window?.hide();
	});
}
