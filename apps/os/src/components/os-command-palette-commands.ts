import {
	ArrowCounterClockwise,
	ArrowsOut,
	CaretLeft,
	CaretRight,
	ChatCircle,
	Desktop,
	FolderOpen,
	GearSix,
	House,
	PencilSimple,
	Plus,
	Stack,
	Tray,
	X,
} from "@phosphor-icons/react";
import { workspaceShortcutLabel } from "@/lib/keyboard";
import { COMMAND_ALIASES } from "@/lib/search-aliases";
import { findPacingSetting } from "@/components/subscription-pacing-search";
import type {
	PaletteCommand,
	PaletteCreateKind,
	WorkspacePaletteActions,
} from "@/components/os-command-palette-search";
import { matchOsPage, osPageParents, osPagePath } from "@/lib/os-navigation";
import { OS_PAGES } from "@/lib/os-pages";
import { isLocalCloudOnlyPath } from "@/lib/local-inference";
import { SETTINGS_PAGES, settingsPagePath } from "@/lib/os-settings-pages";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { WORK_VIEWS, type WorkView } from "@/lib/work-views";

/** One "Go to …" command per Work view, so ⌘K is the first way to find them. */
export function workViewCommands(
	open: (view: WorkView) => void,
): PaletteCommand[] {
	return WORK_VIEWS.map((view) => ({
		id: `work-view-${view.id}`,
		title: `Go to ${view.label}`,
		description: `Work · ${view.description}`,
		icon: SURFACE_ICONS.work,
		run: () => open(view),
	}));
}

export function pageCommands(
	open: (path: string) => void,
	pathname: string,
	onMac = false,
	canOpen: (path: string) => boolean = () => true,
	query = "",
): PaletteCommand[] {
	const params = matchOsPage(pathname)?.params ?? {};
	const commands = OS_PAGES.flatMap((page): PaletteCommand[] => {
		if (!page.palette) return [];
		const path = osPagePath(page, params);
		if (!path || isLocalCloudOnlyPath(path) || !canOpen(path)) return [];
		const chain = osPageParents(page);
		const surface = chain.find((parent) => parent.surfaceId)?.surfaceId;
		return [
			{
				id: `page-${page.id}`,
				title: `Go to ${page.label}`,
				searchName: page.label,
				target: chain.some((parent) => parent.id === "account")
					? "Account"
					: undefined,
				description: [
					...chain.slice(0, -1).map((parent) => parent.label),
					page.description,
				]
					.filter(Boolean)
					.join(" · "),
				icon: surface
					? SURFACE_ICONS[surface]
					: page.id === "home"
						? House
						: page.id === "inbox"
							? Tray
							: GearSix,
				run: () => open(path),
			},
		];
	});
	const pacing = findPacingSetting(query);
	if (pacing && canOpen(settingsPagePath("routing"))) {
		commands.push({
			id: "page-settings-subscription-pacing",
			title: pacing.label,
			description: pacing.context,
			searchContext: pacing.aliases,
			icon: pacing.icon,
			run: () => open(pacing.path),
		});
	}
	for (const section of [
		"notifications",
		"memory",
		"workspace",
		"routing",
		"models",
		"connected-agents",
	] as const) {
		const { label, description } = SETTINGS_PAGES[section];
		commands.push({
			id: `page-settings-${section}`,
			title: `Go to ${label}`,
			searchName: label,
			description: `Settings · ${description}`,
			searchContext:
				section === "models"
					? "ai api key keys openai anthropic claude google gemini azure amazon bedrock cloudflare openrouter gateway subscription model"
					: section === "memory"
						? "remember forget personal data privacy priorities facts"
						: undefined,
			icon: GearSix,
			run: () => open(settingsPagePath(section)),
		});
	}
	for (const page of [
		{
			id: "page-schedules",
			label: "Schedules",
			description: "Skills · reminders and automatic runs",
			path: "/skills?section=schedules",
			icon: SURFACE_ICONS.skills,
			searchContext: "recurring cron repeat timer",
		},
		{
			id: "page-members",
			label: "Members",
			description: "Team · the people in your organization",
			path: "/team?tab=members",
			icon: SURFACE_ICONS.team,
			searchContext: "invite add people colleagues users",
		},
	])
		commands.push({
			...page,
			title: `Go to ${page.label}`,
			searchName: page.label,
			run: () => open(page.path),
		});
	if (onMac) {
		for (const section of ["this-mac", "coding-tools"] as const) {
			const { label, description } = SETTINGS_PAGES[section];
			commands.push({
				id: `page-${section}`,
				title: `Go to ${label}`,
				description,
				target: SETTINGS_PAGES["this-mac"].label,
				icon: Desktop,
				run: () => open(settingsPagePath(section)),
			});
		}
	}
	return commands.map((command) => {
		const words = COMMAND_ALIASES[command.id];
		return words
			? {
					...command,
					searchContext: [command.searchContext, words]
						.filter(Boolean)
						.join(" "),
				}
			: command;
	});
}

/**
 * "New …" commands. Files are created in the workspace on screen; anywhere
 * else the create dialog asks which workspace to use.
 */
export function createCommands(
	start: (kind: PaletteCreateKind) => void,
	workspaceName?: string,
): PaletteCommand[] {
	const target = workspaceName ?? "Choose a workspace";
	const searchContext = workspaceName
		? "in this workspace"
		: "in a workspace you choose";
	return [
		{
			id: "create-workspace",
			title: "New workspace",
			description: "Create · a place for your work, documents and apps",
			icon: Plus,
			run: () => start("workspace"),
		},
		{
			id: "create-task",
			title: "New task",
			description:
				"Create · a task in Work; the camera button above starts one from a photo",
			searchContext: COMMAND_ALIASES["create-task"],
			icon: Plus,
			run: () => start("task"),
		},
		{
			id: "create-document",
			title: "New doc",
			description: "Create · a document",
			target,
			searchContext,
			icon: Plus,
			run: () => start("document"),
		},
		{
			id: "create-sheet",
			title: "New sheet",
			description: "Create · a sheet",
			target,
			searchContext,
			icon: Plus,
			run: () => start("sheet"),
		},
		{
			id: "create-presentation",
			title: "New slides",
			description: "Create · slides",
			target,
			searchContext,
			icon: Plus,
			run: () => start("presentation"),
		},
	];
}

/** The open workspace's tab and layout commands. */
export function workspaceActionCommands({
	workspaceActions,
	commandsOnly,
}: {
	workspaceActions?: WorkspacePaletteActions;
	commandsOnly: boolean;
}): PaletteCommand[] {
	const commands: PaletteCommand[] = [];
	const {
		closeTab,
		reopenTab,
		previousTab,
		nextTab,
		selectTabAt,
		tabCount = 0,
		rename,
		toggleChat,
		toggleFiles,
		toggleFocus,
		focused,
	} = workspaceActions ?? {};
	const showShortcuts = commandsOnly && !!workspaceActions;
	if (closeTab || showShortcuts)
		commands.push({
			id: "close-tab",
			title: "Close tab",
			description: "Close the open file or app",
			icon: X,
			shortcut: workspaceShortcutLabel("W"),
			disabled: !closeTab,
			run: () => closeTab?.(),
		});
	if (showShortcuts) {
		commands.push(
			{
				id: "reopen-tab",
				title: "Reopen closed tab",
				description: "Restore the last tab you closed",
				icon: ArrowCounterClockwise,
				shortcut: workspaceShortcutLabel("Shift+T"),
				disabled: !reopenTab,
				run: () => reopenTab?.(),
			},
			{
				id: "previous-tab",
				title: "Previous tab",
				description: "Switch to the tab to the left",
				icon: CaretLeft,
				shortcut: workspaceShortcutLabel("Shift+["),
				disabled: !previousTab,
				run: () => previousTab?.(),
			},
			{
				id: "next-tab",
				title: "Next tab",
				description: "Switch to the tab to the right",
				icon: CaretRight,
				shortcut: workspaceShortcutLabel("Shift+]"),
				disabled: !nextTab,
				run: () => nextTab?.(),
			},
			...Array.from({ length: 9 }, (_, index) => ({
				id: `jump-tab-${index + 1}`,
				title: `Switch to tab ${index + 1}`,
				description: "Switch by tab position",
				icon: Stack,
				shortcut: workspaceShortcutLabel(String(index + 1)),
				disabled: index >= tabCount,
				run: () => selectTabAt?.(index),
			})),
		);
	}
	if (rename)
		commands.push({
			id: "rename-tab",
			title: "Rename",
			description: "Rename the open file or app",
			icon: PencilSimple,
			run: rename,
		});
	if (toggleChat || showShortcuts)
		commands.push({
			id: "toggle-chat",
			title: "Toggle chat",
			description: "Show or hide workspace chat",
			icon: ChatCircle,
			shortcut: workspaceShortcutLabel("Alt+B"),
			disabled: !toggleChat,
			run: () => toggleChat?.(),
		});
	if (toggleFiles)
		commands.push({
			id: "toggle-files",
			title: "Toggle files",
			description: "Show or hide workspace files",
			icon: FolderOpen,
			shortcut: workspaceShortcutLabel("B"),
			run: toggleFiles,
		});
	if (toggleFocus)
		commands.push({
			id: "focus",
			title: focused ? "Exit focus mode" : "Enter focus mode",
			description: "Toggle focus on the open file or app",
			icon: ArrowsOut,
			shortcut: focused ? "Esc" : undefined,
			run: toggleFocus,
		});
	return commands;
}
