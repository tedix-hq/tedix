import type { PanelApi, PanelState } from "./api";
import { Computer, computer } from "./computer";
import { button, type Child, el } from "./ui-dom";

export const SECTIONS = [
	["general", "General", "window"],
	["this-mac", `This ${Computer}`, "laptop"],
	["account", "Account", "person"],
	["advanced", "Advanced", "terminal"],
] as const;
export type SectionId = (typeof SECTIONS)[number][0];

export interface Setting {
	section: SectionId;
	title: string;
	/** One line under the title: the current value, or why it is unavailable. */
	note?: string;
	searchTerms?: string;
	control: Child[];
}

function select<T extends string>(
	label: string,
	value: T,
	options: [T, string][],
	change: (value: T) => unknown,
	disabled = false,
): HTMLSelectElement {
	const node = el("select");
	node.ariaLabel = label;
	for (const [key, words] of options)
		node.append(Object.assign(el("option", "", words), { value: key }));
	node.value = value;
	node.disabled = disabled;
	node.onchange = () => void change(node.value as T);
	return node;
}

function toggle(
	label: string,
	on: boolean,
	change: (on: boolean) => unknown,
	disabled = false,
): HTMLInputElement {
	const node = Object.assign(el("input", "toggle"), {
		type: "checkbox",
		checked: on,
		disabled,
		ariaLabel: label,
	});
	node.onchange = () => void change(node.checked);
	return node;
}

function folderName(path: string): string {
	return path.split("/").filter(Boolean).pop() ?? path;
}

export function settingsFor(now: PanelState, tedixShell: PanelApi): Setting[] {
	const { app, setup, newChatShortcut } = now;
	const signedIn = setup.app.state === "in";
	const local = app.localWorkspace;
	const noLocal =
		"This copy doesn’t include Tedix on this Mac. Install the full Mac app to use it.";
	const account = (title: string, path: string, note: string): Setting => ({
		section: "account",
		title,
		note,
		control: [
			button("Open", "plain", () => tedixShell.openOs(path), !signedIn, {
				key: `open ${path}`,
			}),
		],
	});
	const localSettings: Setting[] = [
		...(computer === "Mac"
			? [
					{
						section: "this-mac" as const,
						title: "Sign-ins from another browser",
						note: "Open sites signed in, in Default browser tabs.",
						searchTerms: "Chrome Safari Firefox cookies import",
						control: [
							button("Bring sign-ins…", "plain", () =>
								tedixShell.openSignInImport(),
							),
						],
					},
				]
			: []),
		{
			section: "this-mac",
			title: "Folder",
			note: !local
				? noLocal
				: app.localFolder
					? `${folderName(app.localFolder)} — change it in Folder options.`
					: "No folder chosen yet.",
			control: [
				button(
					"Open",
					"plain",
					() => tedixShell.action("local-workspace"),
					!local,
					{ key: "local-workspace" },
				),
			],
		},
		{
			section: "this-mac",
			title: "Models and API keys",
			note: local
				? `Choose a model on this ${computer} for chat, or keep an API key in the Keychain.`
				: noLocal,
			control: [
				button(
					"Choose model",
					"plain",
					() => tedixShell.action("local-workspace"),
					!local,
				),
			],
		},
	];
	/** macOS only: Tedix does not start itself at login on Linux. */
	const openAtLogin: Setting = {
		section: "general",
		title: "Open at login",
		note:
			now.openAtLogin === undefined
				? "Available in the installed app."
				: "Start Tedix in the menu bar when you log in.",
		control: [
			toggle(
				"Open at login",
				now.openAtLogin === true,
				(on) => tedixShell.openAtLogin(on),
				now.openAtLogin === undefined,
			),
		],
	};
	return [
		{
			section: "general",
			title: "Appearance",
			control: [
				select(
					"Appearance",
					app.appearance,
					[
						["system", "Match system"],
						["light", "Light"],
						["dark", "Dark"],
					],
					(mode) => tedixShell.appearance(mode),
				),
			],
		},
		...(computer === "Mac" ? [openAtLogin] : []),
		...(newChatShortcut
			? [
					{
						section: "general" as const,
						title: "New Chat shortcut",
						note:
							newChatShortcut.status === "off"
								? "Off"
								: newChatShortcut.status === "unavailable"
									? `${newChatShortcut.keys} is unavailable.`
									: "Opens the input bar even when Tedix is in the background.",
						control:
							newChatShortcut.status === "active"
								? [el("kbd", "", newChatShortcut.keys)]
								: [],
					},
				]
			: []),
		{
			section: "general",
			title: "Task notifications",
			note:
				now.macNotifications === "on"
					? `When a task on this ${computer} finishes, fails or needs you.`
					: computer === "Mac"
						? "Turn on Mac notifications to hear about tasks while you use another app."
						: "Turn on desktop notifications to hear about tasks while you use another app.",
			control: [
				now.macNotifications !== "on" &&
					button(
						"Turn on",
						"plain",
						() => tedixShell.macNotifications(true),
						false,
						{
							key: "mac-notifications",
						},
					),
				select(
					"Task notifications",
					now.taskNotificationMode,
					[
						["all", "All tasks"],
						["attention", "Only when needed"],
						["off", "Off"],
					],
					(mode) =>
						tedixShell.taskNotifications(
							mode === "all"
								? true
								: mode === "attention"
									? "attention"
									: false,
						),
				),
			],
		},
		// Check this Mac opens this section, so what stopped work comes first.
		...(now.status.runners.length || app.problem
			? [
					{
						section: "this-mac" as const,
						title: `Work on this ${computer}`,
						note: app.problem ?? "Reconnect the apps that do work here.",
						control: [
							button(
								app.problem ? "Retry" : "Restart",
								"plain",
								() => tedixShell.action("restart"),
								false,
								{ pending: "Restarting…" },
							),
						],
					},
				]
			: []),
		...(computer === "Mac" || local ? localSettings : []),
		{
			section: "account",
			title: "Tedix Cloud",
			note: signedIn
				? [setup.app.name, setup.app.email].filter(Boolean).join(" · ") ||
					"Signed in"
				: setup.app.waiting
					? "Finish signing in in your browser."
					: "Sign in to manage your profile, agents and team settings.",
			control: signedIn
				? []
				: [
						button(
							"Sign in",
							"primary",
							() => tedixShell.setup("app-sign-in"),
							setup.app.waiting,
						),
					],
		},
		account(
			"Profile and organizations",
			"/account/settings",
			"Name, language, time zone and memberships.",
		),
		account(
			`Agents on this ${computer}`,
			"/account/settings/coding-tools",
			`Choose which apps can do work on this ${computer}.`,
		),
		account(
			"Providers and routing",
			"/account/settings/models",
			"Models, keys and spend limits for your organization.",
		),
		{
			section: "advanced",
			title: "Version",
			note:
				app.updateFailure ??
				app.updateCheckFailure ??
				app.checked ??
				`Tedix ${app.version}`,
			control: [
				button(
					"Check for updates",
					"plain",
					() => tedixShell.action("check-updates"),
					false,
					{ pending: "Checking…" },
				),
			],
		},
		{
			section: "advanced",
			title: "Diagnostics",
			note: "Setup details without keys or addresses, for a support request.",
			control: [
				button("Copy", "plain", () => tedixShell.copy(setup.report), false, {
					done: "Copied",
					key: "copy-report",
				}),
				button("Logs", "plain", () => tedixShell.action("open-logs")),
			],
		},
		{
			section: "advanced",
			title: `Set up this ${computer}`,
			note: "Run the first-run setup again.",
			control: [
				button(
					"Open",
					"plain",
					() => tedixShell.action("setup-window"),
					false,
					{ key: "setup-window" },
				),
			],
		},
	];
}
