/**
 * Settings that need no Tedix account: the window Cmd+, opens before sign-in,
 * during setup and in Tedix on this Mac. Everyday preferences come first;
 * account-only pages say why they wait for a sign-in; diagnostics stay folded
 * under Advanced. Escape or Close returns to the window that was open.
 */
import type { PanelApi, PanelState } from "./api";
import { computer } from "./computer";
import { icon } from "./icons";
import {
	SECTIONS,
	type SectionId,
	type Setting,
	settingsFor,
} from "./local-setting-definitions";
import { startPanel } from "./panel-startup";
import { button, el, onButtonsChange } from "./ui-dom";

declare const tedixShell: PanelApi;

const nav = document.getElementById("nav")!;
const main = document.getElementById("main")!;
const search = Object.assign(el("input", "search"), {
	type: "search",
	placeholder: "Search settings",
	ariaLabel: "Search settings",
});
const progress = el("div", "panel-progress");
let state: PanelState | undefined;
let permissions: Awaited<ReturnType<PanelApi["browserPermissions"]>> = [];
let updatingPermissions = false;
let permissionError = false;
let advancedOpen = false;
let current: SectionId =
	SECTIONS.find(([id]) => `#${id}` === location.hash)?.[0] ?? "general";

const close = () => void tedixShell.action("close-settings");

function row({ title, note, control }: Setting): HTMLElement {
	return el(
		"div",
		"setting",
		el("div", "", el("div", "title", title), note && el("small", "", note)),
		el("div", "control", ...control),
	);
}

async function updatePermissions(removeId?: string): Promise<void> {
	if (updatingPermissions) return;
	updatingPermissions = true;
	permissionError = false;
	if (!removeId) permissions = [];
	draw();
	try {
		permissions = await tedixShell.browserPermissions(removeId);
	} catch {
		permissionError = true;
	} finally {
		updatingPermissions = false;
		draw();
	}
}

const permissionsTitle = "Browser permissions";
function browserPermissionSettings(): Setting[] {
	return [
		{
			section: "this-mac",
			title: permissionsTitle,
			note: permissionError
				? "Couldn’t update saved permissions. Try again."
				: updatingPermissions
					? "Checking saved sites…"
					: permissions.length
						? "Each Tedi here can click, type and read on its site in a tab you share with it. Tedix still asks in the tab before a step that may send, buy, delete or give access."
						: `No saved sites on this ${computer}. When you share a browser tab with a Tedi, choose Remember for this workspace to save the site.`,
			control: permissionError
				? [
						button("Retry", "plain", () => updatePermissions(), false, {
							key: "browser-permissions-retry",
						}),
					]
				: [],
		},
		...permissions.map(({ id, name, origin }): Setting => ({
			section: "this-mac",
			title: name,
			note: origin,
			searchTerms: permissionsTitle,
			control: [
				Object.assign(
					button(
						"Remove",
						"plain",
						() => updatePermissions(id),
						updatingPermissions,
						{ key: `remove-permission-${id}` },
					),
					{ ariaLabel: `Remove ${name}’s access to ${origin}` },
				),
			],
		})),
	];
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
	const all = [
		...settingsFor(state, tedixShell),
		...browserPermissionSettings(),
	];
	const shown = query
		? all.filter(({ title, note, section, searchTerms }) =>
				[title, note, SECTIONS.find(([id]) => id === section)![1], searchTerms]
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
				button("Clear search", "plain", clearSearch),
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

function clearSearch() {
	search.value = "";
	draw();
	search.focus();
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
	if (event.key !== "Escape" || event.isComposing || event.defaultPrevented)
		return;
	event.preventDefault();
	if (search.value) clearSearch();
	else close();
});
onButtonsChange(draw);
window.addEventListener("focus", () => void updatePermissions());
void updatePermissions();
startPanel(tedixShell, progress, (next) => {
	state = next;
	draw();
});
