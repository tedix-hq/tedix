/**
 * Settings that need no Tedix account: the window Cmd+, opens before sign-in,
 * during setup and in Tedix on this Mac. Everyday preferences come first;
 * account-only pages say why they wait for a sign-in; diagnostics stay folded
 * under Advanced. Escape or Close returns to the window that was open.
 */
import type { PanelApi, PanelState } from "./api";
import { icon } from "./icons";
import { startPanel } from "./panel-startup";
import { button, type Child, el, onButtonsChange } from "./ui-dom";

declare const tedixShell: PanelApi;

const SECTIONS = [
	["general", "General", "window"],
	["this-mac", "This Mac", "laptop"],
	["account", "Account", "person"],
	["advanced", "Advanced", "terminal"],
] as const;
type SectionId = (typeof SECTIONS)[number][0];

interface Setting {
	section: SectionId;
	title: string;
	/** One line under the title: the current value, or why it is unavailable. */
	note?: string;
	control: Child[];
}

const nav = document.getElementById("nav")!;
const main = document.getElementById("main")!;
const search = Object.assign(el("input", "search"), {
	type: "search",
	placeholder: "Search settings",
	ariaLabel: "Search settings",
});
const progress = el("div", "panel-progress");
let state: PanelState | undefined;
let advancedOpen = false;
let current: SectionId =
	SECTIONS.find(([id]) => `#${id}` === location.hash)?.[0] ?? "general";

const close = () => void tedixShell.action("close-settings");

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

function settingsFor(now: PanelState): Setting[] {
	const { app, setup } = now;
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
		{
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
		},
		{
			section: "general",
			title: "Task notifications",
			note: "When a task on this Mac finishes, fails or needs you.",
			control: [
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
				? "Choose a model on this Mac for chat, or keep an API key in the Keychain."
				: noLocal,
			control: [
				button(
					"Choose model",
					"plain",
					() => tedixShell.action("local-model"),
					!local,
				),
			],
		},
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
			"Agents on this Mac",
			"/account/settings/coding-tools",
			"Choose which agents on this Mac take tasks.",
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
			title: "Set up this Mac",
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
		...(now.status.runners.length
			? [
					{
						section: "advanced" as const,
						title: "Runners",
						note: app.problem ?? "Restart the agents that take tasks here.",
						control: [
							button(
								"Restart",
								"plain",
								() => tedixShell.action("restart"),
								false,
								{ pending: "Restarting…" },
							),
						],
					},
				]
			: []),
	];
}

function row({ title, note, control }: Setting): HTMLElement {
	return el(
		"div",
		"setting",
		el("div", "", el("div", "title", title), note && el("small", "", note)),
		el("div", "control", ...control),
	);
}

search.setAttribute("aria-keyshortcuts", "/");
nav.append(el("div", "find", icon("search", 16), search, el("kbd", "", "/")));
const sections = SECTIONS.map(([id, label, glyph]) => {
	const item = el("button", "", icon(glyph, 17), label);
	item.type = "button";
	item.onclick = () => {
		search.value = "";
		current = id;
		draw();
	};
	nav.append(item);
	return { id, item };
});

function draw(): void {
	const query = search.value.trim().toLowerCase();
	for (const { id, item } of sections)
		item.ariaCurrent = id === current && !query ? "page" : null;
	const label = SECTIONS.find(([id]) => id === current)![1];
	const header = el(
		"header",
		"",
		el(
			"div",
			"crumb",
			"Settings › ",
			el("b", "", query ? `Results for “${search.value.trim()}”` : label),
		),
		button("Close", "plain", close),
	);
	if (!state) {
		main.replaceChildren(header, progress);
		return;
	}
	const all = settingsFor(state);
	const shown = query
		? all.filter(({ title, note, section }) =>
				[title, note, SECTIONS.find(([id]) => id === section)![1]]
					.join(" ")
					.toLowerCase()
					.includes(query),
			)
		: all.filter(({ section }) => section === current);
	const body: Node[] = [];
	if (!shown.length)
		body.push(
			el(
				"div",
				"panel-progress",
				"No matching settings.",
				button("Clear search", "plain", () => {
					search.value = "";
					draw();
					search.focus();
				}),
			),
		);
	for (const [id, name] of SECTIONS) {
		const rows = shown.filter(({ section }) => section === id).map(row);
		if (!rows.length) continue;
		if (query) body.push(el("h2", "", name));
		if (id === "advanced") {
			// Folded unless a search points into it.
			const fold = el(
				"details",
				"rows",
				el("summary", "", "Diagnostics and recovery"),
				...rows,
			);
			fold.open = !!query || advancedOpen;
			fold.ontoggle = () => {
				if (!query) advancedOpen = fold.open;
			};
			body.push(fold);
		} else body.push(el("div", "rows", ...rows));
	}
	main.replaceChildren(header, ...body);
}

search.oninput = draw;
document.addEventListener("keydown", (event) => {
	if (
		event.key === "/" &&
		event.target !== search &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.altKey
	) {
		event.preventDefault();
		search.focus();
		search.select();
		return;
	}
	if (event.key !== "Escape") return;
	event.preventDefault();
	close();
});
onButtonsChange(draw);
draw();
startPanel(tedixShell, progress, (next) => {
	state = next;
	draw();
});
