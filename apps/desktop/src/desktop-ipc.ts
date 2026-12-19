import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	app,
	type BrowserWindow,
	clipboard,
	dialog,
	ipcMain,
	shell,
} from "electron";
import type { PanelAction, PanelLink, RunnerField } from "./api";
import { isolatedDesktop } from "./channel";
import { goBackCli } from "./cli";
import type { DesktopInputBar } from "./desktop-input-bar";
import { applyAppearance, type DesktopPanel } from "./desktop-panel";
import type { DesktopRunners } from "./desktop-runners";
import type { createDesktopUpdates } from "./desktop-updates";
import type { fromLocalPage } from "./desktop-window-preload";
import { tell, windowState } from "./desktop-window-state";
import type { createDesktopWindows } from "./desktop-windows";
import { desktopAppPath } from "./harness-target";
import { configureLocalClaude, prepareLocalAgentGateway } from "./local-agent";
import { openLocalTedix, pickLocalFolder } from "./local-mode";
import { scanLocalModels } from "./local-model-scan";
import { openLocalModelChat } from "./local-model-window";
import { bundledLocalAvailable, startBundledLocal } from "./local-service";
import { log } from "./log";
import { linkThisMac } from "./machine-link";
import { isOsHost } from "./navigation";
import {
	pluginAccounts,
	preferredAccount,
	saveAccount,
} from "./plugin-account";
import { setRunnerField } from "./runners-file";
import { changed, saveSettings, steps } from "./setup-runtime";
import type { SetupAction } from "./setup-action-types";
import { setupAction } from "./setup-actions";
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

async function saveClaudePlugin(
	root: string,
	window: BrowserWindow,
): Promise<void> {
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
			if (!actual || actual.email.toLowerCase() !== account.email.toLowerCase())
				throw new Error(
					"Selected " +
						account.email +
						", but the live plugin returned " +
						(actual?.email ?? "no identity") +
						". The choice was not saved.",
				);
			saveAccount(host, account);
			if (host === "codex") {
				steps["check:codex"] = {
					done: `Tedix plugin passed the preferred account check · ${new Date().toLocaleString()}`,
				};
				changed();
			}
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
		if (name === "local-model") return openLocalModelChat();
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
	ipcMain.handle("local-claude", async (event, connect: unknown) => {
		if (
			event.sender !== windowState.setupWindow?.webContents ||
			event.senderFrame !== event.sender.mainFrame ||
			!bundledLocalAvailable() ||
			typeof connect !== "boolean" ||
			notes.localClaudeWorking
		)
			return;
		const progress = (message: string) => {
			notes.localClaudeWorking = message;
			void publish();
		};
		notes.localClaudeError = undefined;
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
			notes.localClaudeError =
				error instanceof Error
					? error.message
					: "Could not change the local connection.";
		} finally {
			notes.localClaudeWorking = undefined;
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
			startRunnersIfStopped: runners.startTaskRunners,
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
			tasksChanged: runners.matchOpenAtLogin,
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
		openLocalModelChat();
	});
	ipcMain.handle("input-close", (event) => {
		if (!fromInputBar(event)) throw new Error("Not allowed");
		inputBar.window?.hide();
	});
}
