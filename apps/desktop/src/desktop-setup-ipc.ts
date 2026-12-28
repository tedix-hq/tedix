import { computer } from "./computer";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactSupportText } from "@tedix/api-contract/utils/support-report";
import { app, type BrowserWindow, dialog, ipcMain, shell } from "electron";
import type { DesktopPanel } from "./desktop-panel";
import type { DesktopRunners } from "./desktop-runners";
import { osPageUrl } from "./desktop-window-navigation";
import type { fromLocalPage as checkLocalPage } from "./desktop-window-preload";
import { windowState } from "./desktop-window-state";
import { configureLocalClaude, prepareLocalAgentGateway } from "./local-agent";
import { bundledLocalAvailable, startBundledLocal } from "./local-service";
import { log } from "./log";
import { linkThisMac } from "./machine-link";
import { isOsHost } from "./navigation";
import {
	pluginAccounts,
	preferredAccount,
	saveAccount,
} from "./plugin-account";
import type { SetupAction } from "./setup-action-types";
import { setupAction } from "./setup-actions";
import { changed, steps } from "./setup-runtime";

export async function saveClaudePlugin(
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
 * Why linking failed, safe to log. The reason can carry text from the server
 * or the page, so credentials and any long opaque value are removed first.
 */
function linkFailure(error: unknown): string {
	return redactSupportText(
		error instanceof Error ? error.message : String(error),
	)
		.replace(/\btdx[a-z]*_[\w-]+|[\w-]{32,}/g, "[removed]")
		.slice(0, 300);
}

export function registerDesktopSetupIpc({
	panel,
	runners,
	fromLocalPage,
	signIn,
}: {
	panel: Pick<DesktopPanel, "notes" | "publish" | "refresh">;
	runners: Pick<DesktopRunners, "startTaskRunners" | "matchOpenAtLogin">;
	fromLocalPage: typeof checkLocalPage;
	signIn: () => Promise<void>;
}): void {
	const { notes, publish, refresh } = panel;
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
				detail: `New sessions on this ${computer} will use your choice. Desktop checks the selected connection before saving.`,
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
				detail: `The live Tedix profile call succeeded. This account is now preferred for new sessions on this ${computer}.`,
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
				try {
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
				} catch (error) {
					const reason = linkFailure(error);
					log(`link-mac: failed (${reason})`);
					// The step logs and shows what is thrown, so it gets the safe reason too.
					throw new Error(reason);
				}
			},
			openSignIn: (url) => shell.openExternal(url),
			openOsInBrowser: (path) => shell.openExternal(osPageUrl(path)),
			// Called once an agent was switched on for tasks.
			startRunnersIfStopped: runners.startTaskRunners,
			confirmRemove: async (name) =>
				(
					await dialog.showMessageBox(asking, {
						type: "question",
						message: `Remove Tedix from ${name}?`,
						detail: `This signs ${name} out of Tedix and removes the Tedix plugin, so ${name} can’t use Tedix or add your team’s instructions to chats. It also stops ${name} from doing work your team assigns on this ${computer}. ${name} itself, its account and your other settings stay. You can choose Connect again at any time.`,
						buttons: ["Remove", "Cancel"],
						defaultId: 1,
						cancelId: 1,
					})
				).response === 0,
			tasksChanged: runners.matchOpenAtLogin,
		});
		await refresh(action === "link-mac");
	});
}
