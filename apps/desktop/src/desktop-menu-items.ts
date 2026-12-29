import { computer } from "./computer";
import {
	app,
	type BaseWindow,
	clipboard,
	type Menu,
	type MenuItemConstructorOptions,
	shell,
} from "electron";
import { desktopName } from "./channel";
import { windowState } from "./desktop-window-state";
import { reloadLocalTedix } from "./local-mode";
import { setupState } from "./setup-state";
import { configDir } from "./shell";
import type { Status } from "./status";
import { diagnosticItems } from "./tray-menu";
import {
	COPY_PAGE_LINK_ID,
	OPEN_IN_BROWSER_ID,
	pageLinkItems,
	shareablePageUrl,
} from "./view-menu";
import { reloadSaved } from "./save-open-files";

export function newChatItem(
	openInputBar: () => void,
): MenuItemConstructorOptions {
	return {
		label: "New Chat…",
		accelerator: "CmdOrCtrl+N",
		click: () => openInputBar(),
	};
}

export function appMenu({
	updateItems,
	runnerItem,
	openSettings,
	openSetup,
	checkThisMac,
	quitFrom,
}: {
	updateItems: MenuItemConstructorOptions[];
	runnerItem?: MenuItemConstructorOptions;
	openSettings: () => void;
	openSetup: () => void;
	checkThisMac: () => void;
	quitFrom: (source: string) => void;
}): MenuItemConstructorOptions {
	const mac = process.platform === "darwin";
	return {
		label: mac ? app.name : "Tedix",
		// Short, like other Mac apps: everything else is in Settings.
		submenu: [
			...(mac ? [{ role: "about" as const }] : []),
			...updateItems,
			{ type: "separator" },
			{
				label: "Settings…",
				accelerator: "CmdOrCtrl+,",
				click: () => openSettings(),
			},
			{ label: `Set up this ${computer}…`, click: () => openSetup() },
			{ label: `Check this ${computer}…`, click: checkThisMac },
			...(runnerItem ? [runnerItem] : []),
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
	};
}

function navigate(action: "back" | "forward"): void {
	const contents = windowState.os?.webContents;
	if (action === "back") contents?.navigationHistory.goBack();
	else contents?.navigationHistory.goForward();
}

/** The page of the window in front: a chat's own window, else the main one. */
function pageInFront(focused: BaseWindow | undefined) {
	const chat = [...windowState.chatWindows].find(
		(window) => window === focused && !window.isDestroyed(),
	);
	return (chat ?? windowState.os)?.webContents;
}

function currentPageUrl(): string | undefined {
	const contents = windowState.os?.webContents;
	return contents && !contents.isDestroyed() ? contents.getURL() : undefined;
}

export function viewMenu(
	openOsPage: (path: string) => Promise<void>,
	zoomItems: () => MenuItemConstructorOptions[],
): MenuItemConstructorOptions {
	return {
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
					if (!reloadLocalTedix(focused))
						void reloadSaved(pageInFront(focused));
				},
			},
			{
				label: "Reload Without Cache",
				accelerator: "CmdOrCtrl+Shift+R",
				click: (_item, focused) => {
					if (!reloadLocalTedix(focused))
						void reloadSaved(pageInFront(focused), false);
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
	};
}

export function bindViewMenu(menu: Menu): void {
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

/** macOS cuts the middle out of a long menu line, so a message takes several. */
function menuLines(message: string): string[] {
	const lines: string[] = [];
	for (const word of message.split(/\s+/).filter(Boolean)) {
		const line = lines.at(-1);
		if (line !== undefined && line.length + word.length < 50)
			lines[lines.length - 1] = `${line} ${word}`;
		else lines.push(word);
	}
	return lines;
}

export function trayMenuItems({
	status,
	menuLabel,
	runnerMessage,
	runnerItem,
	updateItems,
	machineApprovals,
	reopenTedix,
	openInputBar,
	openOsPage,
	openSettings,
	pauseMachineTools,
	checkThisMac,
	quitFrom,
}: {
	status: Status | undefined;
	menuLabel: string;
	runnerMessage: string;
	runnerItem: MenuItemConstructorOptions;
	updateItems: MenuItemConstructorOptions[];
	machineApprovals: number;
	reopenTedix: () => void;
	openInputBar: () => void;
	openOsPage: (path: string) => Promise<void>;
	openSettings: (section?: "this-mac") => void;
	pauseMachineTools: (paused: boolean) => Promise<void>;
	checkThisMac: () => void;
	quitFrom: (source: string) => void;
}): MenuItemConstructorOptions[] {
	return [
		{ label: `Open ${desktopName}`, click: reopenTedix },
		...(menuLabel
			? [
					{
						label: menuLabel,
						click: () => void openOsPage("/work?tab=needs-you&type=decisions"),
					},
				]
			: []),
		newChatItem(openInputBar),
		{ type: "separator" },
		// Keep the outcome visible even if Settings cannot load.
		...menuLines(runnerMessage).map((label) => ({ label, enabled: false })),
		runnerItem,
		...(status?.servingIndex === undefined
			? []
			: [
					{
						label: `File Changes and Commands: ${status.machineWrite ? "on" : "off"}`,
						click: () => openSettings("this-mac"),
					},
					...(machineApprovals > 0
						? [
								{
									label: `${machineApprovals} ${machineApprovals === 1 ? "request" : "requests"} to change this ${computer}`,
									click: () =>
										void openOsPage("/work?tab=needs-you&type=approvals"),
								},
							]
						: []),
					{
						label: status.machineToolsPaused
							? "Resume Remote Requests"
							: "Pause Remote Requests",
						click: () => void pauseMachineTools(!status.machineToolsPaused),
					},
				]),
		{ type: "separator" },
		...updateItems,
		{ label: `Check this ${computer}…`, click: checkThisMac },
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
	];
}
