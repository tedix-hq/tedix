import { EntityAvatar } from "@/shared/entity-avatar";
import {
	AppWindow,
	ArrowsOut,
	ArrowCounterClockwise,
	CaretLeft,
	CaretRight,
	ChatCircle,
	Desktop,
	FolderOpen,
	GearSix,
	House,
	Lightning,
	MagnifyingGlass,
	PencilSimple,
	Plus,
	Pulse,
	SignOut,
	SquaresFour,
	Stack,
	Tray,
	X,
} from "@phosphor-icons/react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { OS_COPY } from "@/shared/os-copy";
import { useOsLocale } from "@/lib/use-os-locale";
import {
	OS_PAGES,
	matchOsPage,
	osPageParents,
	osPagePath,
} from "@/lib/os-navigation";
import type { ComponentType } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { CreateOutputAppDialog } from "@/components/create-doc-app-dialog";
import { workspaceShortcutLabel } from "@/components/canvas-workpiece-tabs";
import { WorkspaceFormDialog } from "@/components/workspace-actions";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	CommandPalette,
	CommandPaletteTitle,
} from "@/components/kumo/command-palette";
import { Kbd } from "@/components/kumo/kbd";
import {
	appListQueryOptions,
	commandPaletteOutputLibraryQueryOptions,
	commandPaletteWorkspaceAppsQueryOptions,
	commandPaletteWorkspaceOutputsQueryOptions,
	commandPaletteWorkspacesQueryOptions,
	skillCatalogQueryOptions,
	skillRunHistoryQueryOptions,
	tediRosterQueryOptions,
	workAppsQueryOptions,
	workItemListQueryOptions,
	workspaceAppSearchQueryOptions,
	workspacePreferencesQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/os-query-options";
import { canvasDocKey } from "@/lib/canvas-search";
import { clearAppRuntimeCodeStore } from "@/lib/app-runtime-code-store";
import { desktopShell } from "@/lib/desktop-shell";
import { SETTINGS_PAGES, settingsPagePath } from "@/lib/os-settings-pages";
import { primaryOutputNavigationTarget } from "@/lib/output-navigation";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { workCapacitySearch } from "@/lib/work-route-search";
import { openableWorkViews, WORK_VIEWS, type WorkView } from "@/lib/work-views";
import { workspaceOutputEditors } from "@/lib/workspace-output-editors";
import { OS_LOGOUT_PATH } from "@/shared/session-status";

// Other resource groups remain bounded; workspace search loads every page.
const PALETTE_LIST_LIMIT = 12;
const PALETTE_RUNS_LIMIT = 8;
// How many recently opened workspaces lead the list before anything is typed.
const PALETTE_RECENT_LIMIT = 5;

type PaletteCreateKind = "workspace" | "document" | "sheet" | "presentation";

type WorkspacePaletteActions = {
	closeTab?: () => void;
	reopenTab?: () => void;
	previousTab?: () => void;
	nextTab?: () => void;
	selectTabAt?: (index: number) => void;
	tabCount?: number;
	rename?: () => void;
	toggleChat?: () => void;
	toggleFiles?: () => void;
	toggleFocus?: () => void;
	focused?: boolean;
};

type PaletteCommand = {
	id: string;
	title: string;
	description: string;
	target?: string;
	icon: ComponentType<{ size?: number; className?: string }>;
	shortcut?: string;
	disabled?: boolean;
	fuzzyTitle?: boolean;
	searchName?: string;
	searchContext?: string;
	serverMatch?: boolean;
	workspace?: {
		id: string;
		name: string;
		visibility: string;
		iconUrl?: string | null;
	};
	run: () => void;
};

type PaletteGroup = {
	id: string;
	label: string;
	items: PaletteCommand[];
};

/** One "Go to …" command per Work view, so ⌘K is the first way to find them. */
function workViewCommands(
	open: (view: WorkView) => void,
	views: readonly WorkView[] = WORK_VIEWS,
): PaletteCommand[] {
	return views.map((view) => ({
		id: `work-view-${view.id}`,
		title: `Go to ${view.label}`,
		description: `Work · ${view.description}`,
		icon: SURFACE_ICONS.work,
		run: () => open(view),
	}));
}

function pageCommands(
	open: (path: string) => void,
	pathname: string,
	onMac = false,
): PaletteCommand[] {
	const params = matchOsPage(pathname)?.params ?? {};
	const commands = OS_PAGES.flatMap((page): PaletteCommand[] => {
		if (!page.palette) return [];
		const path = osPagePath(page, params);
		if (!path) return [];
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
	return commands;
}

/**
 * "New …" commands. Files are created in the workspace on screen; anywhere
 * else the create dialog asks which workspace to use.
 */
function createCommands(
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

function queryTokens(query: string): string[] {
	return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

// Subsequence scoring from the Cloudflare OS palette. Prefer adjacent
// characters, word boundaries and matches near the start of the title.
function fuzzyMatch(text: string, query: string) {
	const title = text.toLowerCase();
	const indices: number[] = [];
	let score = 0;
	let consecutive = 0;
	let previous = -2;
	for (const character of query) {
		const found = title.indexOf(character, previous + 1);
		if (found === -1) return null;
		indices.push(found);
		if (found === previous + 1) {
			consecutive += 1;
			score += 5 + consecutive;
		} else {
			consecutive = 0;
			score += 1;
		}
		if (found === 0 || /[\s\-_/]/.test(title[found - 1]!)) score += 10;
		previous = found + character.length - 1;
	}
	return { score: score - (indices[0] ?? 0), indices };
}

function matchesCommand(command: PaletteCommand, query: string): boolean {
	return commandScore(command, query) > 0;
}

/**
 * How well a command answers the query, higher first: the whole name, the
 * start of the name, the starts of words in the name, anywhere in the name,
 * then the description only. 0 means it does not match.
 */
function commandScore(command: PaletteCommand, query: string): number {
	const tokens = queryTokens(query);
	if (tokens.length === 0) return 1;
	const typed = tokens.join(" ");
	const score = Math.max(
		nameScore(command.title, tokens, typed),
		command.searchName ? nameScore(command.searchName, tokens, typed) : 0,
	);
	if (score) return score;
	if (command.fuzzyTitle) {
		const match = fuzzyMatch(command.title, typed);
		// Keep any subsequence below a substring while preserving its rank.
		if (match) return 1.5 + Math.atan(match.score) / Math.PI;
	}
	const haystack =
		`${command.title} ${command.description} ${command.searchContext ?? ""}`.toLowerCase();
	return command.serverMatch ||
		tokens.every((token) => haystack.includes(token))
		? 1
		: 0;
}

function nameScore(name: string, tokens: string[], typed: string): number {
	const title = name.toLowerCase();
	if (title === typed) return 5;
	if (title.startsWith(typed)) return 4;
	const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	if (tokens.every((token) => words.some((word) => word.startsWith(token))))
		return 3;
	return tokens.every((token) => title.includes(token)) ? 2 : 0;
}

/**
 * The commands that match, best first. Equally good workspaces are ordered by
 * when the person last opened them; everything else keeps its given order.
 */
function rankCommands(
	commands: readonly PaletteCommand[],
	query: string,
	lastOpenedAt: ReadonlyMap<string, string> = new Map(),
): PaletteCommand[] {
	const opened = (command: PaletteCommand) =>
		(command.workspace && lastOpenedAt.get(command.workspace.id)) || "";
	return commands
		.map((command, index) => ({
			command,
			index,
			score: commandScore(command, query),
		}))
		.filter((entry) => entry.score > 0)
		.sort(
			(left, right) =>
				right.score - left.score ||
				opened(right.command).localeCompare(opened(left.command)) ||
				left.index - right.index,
		)
		.map((entry) => entry.command);
}

/** Split text into runs, marking the parts the query matched. */
function highlightParts(
	text: string,
	query: string,
	fuzzyTitle = false,
): { text: string; match: boolean }[] {
	const lower = text.toLowerCase();
	const tokens = queryTokens(query);
	// Lowercasing can change the length of unusual text; leave that unmarked.
	if (tokens.length === 0 || lower.length !== text.length)
		return [{ text, match: false }];
	const ranges: [number, number][] = [];
	for (const token of tokens) {
		for (
			let at = lower.indexOf(token);
			at !== -1;
			at = lower.indexOf(token, at + token.length)
		)
			ranges.push([at, at + token.length]);
	}
	if (fuzzyTitle && !tokens.every((token) => lower.includes(token))) {
		const match = fuzzyMatch(text, tokens.join(" "));
		if (match) {
			ranges.length = 0;
			for (const at of match.indices) {
				const character = lower.codePointAt(at)!;
				ranges.push([at, at + (character > 0xffff ? 2 : 1)]);
			}
		}
	}
	ranges.sort((left, right) => left[0] - right[0]);
	const parts: { text: string; match: boolean }[] = [];
	let cursor = 0;
	for (const [start, end] of ranges) {
		if (end <= cursor) continue;
		const from = Math.max(start, cursor);
		if (from > cursor)
			parts.push({ text: text.slice(cursor, from), match: false });
		const last = parts.at(-1);
		if (last?.match) last.text += text.slice(from, end);
		else parts.push({ text: text.slice(from, end), match: true });
		cursor = end;
	}
	if (cursor < text.length)
		parts.push({ text: text.slice(cursor), match: false });
	return parts;
}

function Highlighted({
	text,
	query,
	fuzzyTitle,
}: {
	text: string;
	query: string;
	fuzzyTitle?: boolean;
}) {
	return (
		<>
			{highlightParts(text, query, fuzzyTitle).map((part, index) =>
				part.match ? (
					<mark
						className="rounded-xs bg-kumo-warning-tint text-inherit"
						key={index}
					>
						{part.text}
					</mark>
				) : (
					part.text
				),
			)}
		</>
	);
}

function useLoadPalettePages(
	enabled: boolean,
	{
		hasNextPage,
		isFetching,
		isFetchNextPageError,
		fetchNextPage,
	}: {
		hasNextPage: boolean;
		isFetching: boolean;
		isFetchNextPageError: boolean;
		fetchNextPage: () => Promise<unknown>;
	},
) {
	useEffect(() => {
		if (enabled && hasNextPage && !isFetching && !isFetchNextPageError) {
			void fetchNextPage();
		}
	}, [enabled, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
}

export function OsCommandPalette({
	open,
	onOpenChange,
	workspaceActions,
	workspaceName,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	workspaceActions?: WorkspacePaletteActions;
	workspaceName?: string;
}) {
	const locale = useOsLocale();
	const organizationName =
		useOsOperationalContext().data?.organization.name ?? "Organization";
	const onMac = Boolean(desktopShell());
	const navigate = useNavigate();
	const pathname = useLocation({ select: (location) => location.pathname });
	const [query, setQuery] = useState("");
	const commandsOnly = query.startsWith(">");
	const searchQuery = commandsOnly ? query.slice(1) : query;
	const lookupText = commandsOnly ? "" : queryTokens(searchQuery).join(" ");
	const [debouncedLookup, setDebouncedLookup] = useState("");
	useEffect(() => {
		if (!open || !lookupText) {
			setDebouncedLookup("");
			return;
		}
		const timer = window.setTimeout(() => setDebouncedLookup(lookupText), 120);
		return () => window.clearTimeout(timer);
	}, [open, lookupText]);
	const lookupReady = open && !!lookupText && lookupText === debouncedLookup;
	const canSearchWork = !!lookupText && lookupText.length <= 200;
	const canSearchTerms = canSearchWork && lookupText.split(" ").length <= 12;
	const isWorkId = /^[0-9a-f-]{6,36}$/.test(lookupText);
	// A "New …" command hides the search and shows its dialog in the same
	// place, so the page that opened the palette needs no dialog of its own.
	const [creating, setCreating] = useState<PaletteCreateKind | null>(null);
	const currentPage = matchOsPage(pathname);
	const currentWorkspaceId =
		currentPage?.page.id === "workspace"
			? currentPage.params.workspaceId
			: undefined;
	// The shell mounts the palette on demand, without a Kumo Dialog.Trigger.
	const [returnFocus] = useState(() =>
		typeof document === "undefined" ? null : document.activeElement,
	);
	const stillOpen = useRef(open);
	const restoreFocusOnClose = useRef(true);
	useEffect(() => {
		stillOpen.current = open;
		if (!open) return;
		return () => {
			stillOpen.current = false;
			requestAnimationFrame(() => {
				if (
					!stillOpen.current &&
					restoreFocusOnClose.current &&
					returnFocus instanceof HTMLElement &&
					returnFocus.isConnected
				) {
					returnFocus.focus({ preventScroll: true });
				}
			});
		};
	}, [open, returnFocus]);
	const workspaces = useInfiniteQuery({
		...commandPaletteWorkspacesQueryOptions(PALETTE_LIST_LIMIT),
		enabled: open,
		staleTime: 30_000,
	});
	useLoadPalettePages(open, workspaces);
	const outputs = useQuery({
		...commandPaletteOutputLibraryQueryOptions(PALETTE_LIST_LIMIT),
		enabled: open && !currentWorkspaceId,
		staleTime: 30_000,
	});
	const apps = useQuery({
		...appListQueryOptions(PALETTE_LIST_LIMIT),
		enabled: open && !currentWorkspaceId,
		staleTime: 30_000,
	});
	const workTitles = useQuery({
		...workItemListQueryOptions({
			titleContains: lookupText,
			limit: PALETTE_LIST_LIMIT,
		}),
		enabled: lookupReady && canSearchWork,
	});
	const workIds = useQuery({
		...workItemListQueryOptions({
			idPrefix: lookupText,
			limit: PALETTE_LIST_LIMIT,
		}),
		enabled: lookupReady && isWorkId,
	});
	const tedis = useQuery({
		...tediRosterQueryOptions(PALETTE_LIST_LIMIT, { search: lookupText }),
		enabled: lookupReady && canSearchTerms,
	});
	const installedApps = useQuery({
		...workspaceAppSearchQueryOptions(lookupText, PALETTE_LIST_LIMIT),
		enabled: lookupReady && canSearchTerms,
	});
	const workspaceOutputs = useInfiniteQuery({
		...commandPaletteWorkspaceOutputsQueryOptions(currentWorkspaceId ?? ""),
		enabled: open && !!currentWorkspaceId,
		staleTime: 0,
	});
	const workspaceApps = useInfiniteQuery({
		...commandPaletteWorkspaceAppsQueryOptions(currentWorkspaceId ?? ""),
		enabled: open && !!currentWorkspaceId,
		staleTime: 0,
	});
	const workspaceResources = useQuery({
		...workspaceResourcesQueryOptions(currentWorkspaceId ?? ""),
		enabled: open && !!currentWorkspaceId && !commandsOnly,
		staleTime: 30_000,
	});
	const searchingWorkspace =
		!!currentWorkspaceId && !commandsOnly && searchQuery.trim() !== "";
	useLoadPalettePages(open && searchingWorkspace, workspaceOutputs);
	useLoadPalettePages(open && searchingWorkspace, workspaceApps);
	const skills = useQuery({
		...skillCatalogQueryOptions(PALETTE_LIST_LIMIT),
		enabled: open,
		staleTime: 30_000,
	});
	const runs = useQuery({
		...skillRunHistoryQueryOptions(PALETTE_RUNS_LIMIT),
		enabled: open,
		staleTime: 30_000,
	});
	// Decides which Work views are offered; a view whose app is missing or not
	// yet known is left out instead of leading to "not available".
	const workApps = useQuery({
		...workAppsQueryOptions(),
		enabled: open,
		staleTime: 30_000,
	});
	// Only orders workspaces; when it cannot be read they keep their given order.
	const preferences = useQuery({
		...workspacePreferencesQueryOptions(),
		enabled: open,
		staleTime: 30_000,
	});
	const lastOpenedAt = useMemo(
		() =>
			new Map(
				(preferences.data?.items ?? []).flatMap((preference) =>
					preference.lastOpenedAt
						? [[preference.workspaceId, preference.lastOpenedAt] as const]
						: [],
				),
			),
		[preferences.data],
	);
	const resources = [
		{ label: "Workspaces", query: workspaces },
		{
			label: OS_COPY.navigation.outputs,
			query: currentWorkspaceId ? workspaceOutputs : outputs,
		},
		{ label: "Apps", query: currentWorkspaceId ? workspaceApps : apps },
		...(currentWorkspaceId
			? [{ label: "Workspace app bindings", query: workspaceResources }]
			: []),
		{ label: "Skills", query: skills },
		{ label: "Recent runs", query: runs },
		...(lookupReady && canSearchWork
			? [{ label: "Work Items", query: workTitles }]
			: []),
		...(lookupReady && isWorkId ? [{ label: "Work IDs", query: workIds }] : []),
		...(lookupReady && canSearchTerms
			? [
					{ label: "Tedis", query: tedis },
					{ label: "Workspace apps", query: installedApps },
				]
			: []),
	];
	const loadingResources =
		!commandsOnly &&
		((canSearchWork && !lookupReady) ||
			resources.some(({ query }) => query.isPending) ||
			(searchingWorkspace &&
				[workspaceOutputs, workspaceApps].some(
					(query) => query.hasNextPage && !query.isError,
				)));
	const failedResources = commandsOnly
		? []
		: resources.filter(({ query }) => query.isError);
	const [retryingResources, setRetryingResources] = useState<
		{ label: string; cached: boolean }[]
	>([]);
	const unavailableResources = retryingResources.length
		? retryingResources
		: failedResources.map(({ label, query }) => ({
				label,
				cached: query.data !== undefined,
			}));
	const retrying =
		retryingResources.length > 0 ||
		failedResources.some(({ query }) => query.isFetching);
	const retryFailedResources = () => {
		if (!open || retrying || failedResources.length === 0) return;
		setRetryingResources(unavailableResources);
		void Promise.allSettled(
			failedResources.map(({ query }) =>
				"isFetchNextPageError" in query && query.isFetchNextPageError
					? query.fetchNextPage({ cancelRefetch: false })
					: query.refetch({ cancelRefetch: false }),
			),
		).then(() => setRetryingResources([]));
	};

	const groups = useMemo<PaletteGroup[]>(() => {
		const pages = pageCommands(
			(path) => void navigate({ to: path }),
			pathname,
			onMac,
		);
		const openWorkspaceItem = (
			workspaceId: string,
			type: "output" | "gadget",
			id: string,
		) =>
			void navigate({
				to: "/workspace/$workspaceId",
				params: { workspaceId },
				search: (previous) => ({
					...previous,
					workpiece: canvasDocKey({ type, id }),
					view: undefined,
					pane: "workpiece",
				}),
			});

		const workspaceItems =
			workspaces.data?.pages.flatMap((page) => page.items) ?? [];
		const currentWorkspaceName = currentWorkspaceId
			? (workspaceName ??
				workspaceItems.find((workspace) => workspace.id === currentWorkspaceId)
					?.name ??
				"Workspace")
			: undefined;
		const workspaceCommands: PaletteCommand[] = workspaceItems.map(
			(workspace) => ({
				id: `workspace-${workspace.id}`,
				workspace,
				title: workspace.name,
				description: "Workspace · open its apps and documents",
				icon: SquaresFour,
				run: () => {
					void navigate({
						to: "/workspace/$workspaceId",
						params: { workspaceId: workspace.id },
					});
				},
			}),
		);
		const outputCommands: PaletteCommand[] = currentWorkspaceId
			? (workspaceOutputs.data?.pages.flatMap((page) => page.items) ?? []).map(
					(output) => ({
						id: `output-${output.id}`,
						title: output.title,
						description: output.kind,
						target: currentWorkspaceName,
						icon: Stack,
						fuzzyTitle: true,
						run: () =>
							openWorkspaceItem(currentWorkspaceId, "output", output.id),
					}),
				)
			: (outputs.data?.items ?? []).map((item) => {
					const output = item.output;
					const activeWorkspaceIds = new Set(
						item.workspace?.status === "active" ? [item.workspace.id] : [],
					);
					const target = primaryOutputNavigationTarget(
						output,
						activeWorkspaceIds,
					);
					return {
						id: `output-${output.id}`,
						title: output.title,
						description: `${output.kind} · ${output.workspaceId && activeWorkspaceIds.has(output.workspaceId) ? "open collaboratively" : "document"}`,
						target:
							target.kind === "workspace" ? item.workspace?.name : undefined,
						icon: Stack,
						run: () => {
							if (target.kind === "workspace") {
								void navigate({
									to: "/workspace/$workspaceId",
									params: { workspaceId: target.workspaceId },
									search: target.search,
								});
								return;
							}
							void navigate({
								to: "/outputs/$outputId",
								params: { outputId: target.outputId },
							});
						},
					};
				});
		const workspaceAppItems =
			workspaceApps.data?.pages.flatMap((page) => page.items) ?? [];
		const fileEditorIds = new Set(
			workspaceOutputEditors(
				workspaceResources.data?.items ?? [],
				workspaceAppItems,
			).values(),
		);
		const appCommands: PaletteCommand[] = currentWorkspaceId
			? (workspaceResources.data ? workspaceAppItems : [])
					.filter((app) => !fileEditorIds.has(app.id))
					.map((app) => ({
						id: `app-${app.id}`,
						title: app.name,
						target: currentWorkspaceName,
						description: ["Workspace app", app.description]
							.filter(Boolean)
							.join(" · "),
						icon: AppWindow,
						fuzzyTitle: true,
						run: () => openWorkspaceItem(currentWorkspaceId, "gadget", app.id),
					}))
			: (apps.data?.data ?? []).map((app) => ({
					id: `app-${app.id}`,
					title: app.name,
					description: `${app.slug} · app`,
					icon: AppWindow,
					run: () =>
						void navigate({ to: "/apps/$appId", params: { appId: app.id } }),
				}));
		const installedAppCommands: PaletteCommand[] = (
			lookupReady && canSearchTerms ? (installedApps.data?.items ?? []) : []
		)
			.filter((app) => app.workspaceId !== currentWorkspaceId)
			.map((app) => ({
				id: `workspace-app-${app.id}`,
				title: app.name,
				target: app.workspaceName,
				searchContext: app.workspaceName,
				description: ["Workspace app", app.description]
					.filter(Boolean)
					.join(" · "),
				icon: AppWindow,
				run: () => openWorkspaceItem(app.workspaceId, "gadget", app.id),
			}));
		const workItems = new Map(
			(lookupReady
				? [
						...(canSearchWork ? (workTitles.data?.data ?? []) : []),
						...(isWorkId ? (workIds.data?.data ?? []) : []),
					]
				: []
			).map((item) => [item.id, item]),
		);
		const workItemCommands: PaletteCommand[] = [...workItems.values()].map(
			(item) => ({
				id: `work-item-${item.id}`,
				title: item.title,
				searchName: item.id,
				description: `Work Item · ${item.id.slice(0, 8)}`,
				icon: SURFACE_ICONS.work,
				run: () =>
					void navigate({
						to: "/work/items/$workItemId",
						params: { workItemId: item.id },
					}),
			}),
		);
		const tediCommands: PaletteCommand[] = (
			lookupReady && canSearchTerms ? (tedis.data?.data ?? []) : []
		).map((tedi) => ({
			id: `tedi-${tedi.id}`,
			title: tedi.displayName ?? tedi.name,
			searchName: tedi.name,
			description: "Tedi",
			serverMatch: true, // The roster can match active role assignments.
			icon: SURFACE_ICONS.team,
			run: () =>
				void navigate({ to: "/team/$tediId", params: { tediId: tedi.id } }),
		}));
		const skillEntries = skills.data?.entries ?? [];
		const skillTitles = new Map(
			skillEntries.map((skill) => [skill.id, skill.title]),
		);
		const skillCommands: PaletteCommand[] = skillEntries.map((skill) => ({
			id: `skill-${skill.id}`,
			title: skill.title,
			description: skill.slug ? `${skill.slug} · skill` : "Skill",
			icon: Lightning,
			run: () =>
				void navigate({
					to: "/skills/$skillId",
					params: { skillId: skill.id },
				}),
		}));
		const runCommands: PaletteCommand[] = (runs.data?.runs ?? []).map(
			(run) => ({
				id: `run-${run.id}`,
				title: skillTitles.get(run.skillId) || run.skillSlug || "Unknown skill",
				description: `${run.status} · automation run`,
				icon: Pulse,
				run: () =>
					void navigate({
						to: "/work/runs/$runId",
						params: { runId: run.id },
					}),
			}),
		);

		const workViews = openableWorkViews(
			(workApps.data?.items ?? []).map((item) => ({
				gadget: item.gadget,
				manifest: item.currentRevision.manifest,
			})),
		);
		const workViewItems = workViewCommands((view) => {
			if (view.to === "/work")
				void navigate({ to: view.to, search: view.search });
			else if (view.to === "/work/capacity")
				void navigate({
					to: view.to,
					search: workCapacitySearch(view.search ?? {}),
				});
			else void navigate({ to: view.to });
		}, workViews);

		const create = createCommands(setCreating, currentWorkspaceName);
		const accountCommands: PaletteCommand[] = [
			{
				id: "theme",
				title: "Theme",
				description: "Appearance · choose light mode, dark mode, or system",
				target: "Account",
				icon: GearSix,
				run: () => void navigate({ to: "/account/settings" }),
			},
			{
				id: "sign-out",
				title: OS_COPY.navigation.signOut,
				description: "Sign out of Tedix",
				target: "Account",
				icon: SignOut,
				run: () => {
					void clearAppRuntimeCodeStore();
					window.location.assign(OS_LOGOUT_PATH);
				},
			},
		];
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
		if (currentWorkspaceId)
			commands.push({
				id: "open-settings",
				title: "Open settings",
				description: "Open personal settings",
				target: "Account",
				icon: GearSix,
				run: () => void navigate({ to: "/account/settings" }),
			});
		return [
			{
				id: "commands",
				label: currentWorkspaceId ? "Commands" : "Create",
				items: [
					...commands.map((command) => ({
						...command,
						target: currentWorkspaceName,
					})),
					...create,
					...accountCommands,
				],
			},
			{ id: "pages", label: "OS", items: pages },
			{ id: "work-views", label: "Work views", items: workViewItems },
			{
				id: "workspaces",
				label: "Workspaces and Apps",
				items: workspaceCommands,
			},
			{
				id: "outputs",
				label: OS_COPY.navigation.outputs,
				items: outputCommands,
			},
			{ id: "apps", label: "Apps", items: appCommands },
			{
				id: "workspace-apps",
				label: "Workspace apps",
				items: installedAppCommands,
			},
			{ id: "work-items", label: "Work Items", items: workItemCommands },
			{ id: "tedis", label: "Tedis", items: tediCommands },
			{ id: "skills", label: "Skills", items: skillCommands },
			{ id: "runs", label: "Recent runs", items: runCommands },
		];
	}, [
		apps.data,
		canSearchTerms,
		canSearchWork,
		commandsOnly,
		currentWorkspaceId,
		installedApps.data,
		isWorkId,
		lookupReady,
		navigate,
		onMac,
		pathname,
		locale,
		outputs.data,
		runs.data,
		skills.data,
		tedis.data,
		workApps.data,
		workIds.data,
		workTitles.data,
		workspaceActions,
		workspaceName,
		workspaceApps.data,
		workspaceOutputs.data,
		workspaceResources.data,
		workspaces.data,
	]);

	const filteredGroups = useMemo(() => {
		if (commandsOnly) {
			return groups
				.filter((group) => group.id === "commands")
				.map((group) => ({
					...group,
					items: rankCommands(group.items, searchQuery),
				}))
				.filter((group) => group.items.length > 0);
		}
		if (queryTokens(searchQuery).length === 0) {
			// Nothing typed yet: lead with the workspaces opened most recently.
			const recent = rankCommands(
				groups
					.find((group) => group.id === "workspaces")!
					.items.filter(
						(item) => item.workspace && lastOpenedAt.has(item.workspace.id),
					),
				"",
				lastOpenedAt,
			).slice(0, PALETTE_RECENT_LIMIT);
			return [
				{ id: "recent-workspaces", label: "Recent workspaces", items: recent },
				...groups.map((group) =>
					group.id === "workspaces"
						? {
								...group,
								items: group.items.filter((item) => !recent.includes(item)),
							}
						: currentWorkspaceId &&
							  (group.id === "outputs" || group.id === "apps")
							? { ...group, items: group.items.slice(0, PALETTE_LIST_LIMIT) }
							: group,
				),
			].filter((group) => group.items.length > 0);
		}
		const items = rankCommands(
			groups.flatMap((group) => group.items),
			searchQuery,
			lastOpenedAt,
		);
		return items.length ? [{ id: "matches", label: "Results", items }] : [];
	}, [commandsOnly, currentWorkspaceId, groups, lastOpenedAt, searchQuery]);
	const resultCount = filteredGroups.reduce(
		(sum, group) => sum + group.items.length,
		0,
	);

	const select = (command: PaletteCommand) => {
		if (command.disabled) return;
		setQuery("");
		if (command.id.startsWith("create-")) {
			// Stay mounted: the dialog replaces the search until it is done.
			command.run();
			return;
		}
		restoreFocusOnClose.current = command.id !== "rename-tab";
		onOpenChange(false);
		command.run();
	};
	const finishCreating = () => {
		setCreating(null);
		onOpenChange(false);
	};

	if (creating === "workspace")
		return (
			<WorkspaceFormDialog
				mode="create"
				open
				onOpenChange={(nextOpen) => {
					if (!nextOpen) finishCreating();
				}}
				onSaved={(workspace) =>
					void navigate({
						to: "/workspace/$workspaceId",
						params: { workspaceId: workspace.id },
					})
				}
			/>
		);
	if (creating)
		return (
			<CreateOutputAppDialog
				kind={creating}
				workspaceId={currentWorkspaceId}
				onClose={finishCreating}
				onCreated={(gadget) =>
					void navigate({
						to: "/workspace/$workspaceId",
						params: { workspaceId: gadget.workspaceId },
						search: {
							workpiece: canvasDocKey({ type: "gadget", id: gadget.id }),
							pane: "workpiece",
						},
					})
				}
				onOpenOutput={(output) =>
					void navigate({
						to: "/outputs/$outputId",
						params: { outputId: output.id },
					})
				}
			/>
		);

	return (
		<CommandPalette.Root<PaletteGroup, PaletteCommand>
			filter={() => true}
			getSelectableItems={(items) => items.flatMap((group) => group.items)}
			itemToStringValue={(group) => group.label}
			items={filteredGroups}
			onOpenChange={(nextOpen) => {
				onOpenChange(nextOpen);
				if (!nextOpen) setQuery("");
			}}
			onSelect={select}
			onValueChange={setQuery}
			open={open}
			value={query}
		>
			<CommandPaletteTitle className="sr-only">
				Quick search
			</CommandPaletteTitle>
			<CommandPalette.Input
				aria-label="Search OS pages and resources"
				autoComplete="off"
				className="type-tedix-control"
				leading={<MagnifyingGlass size={16} className="text-kumo-subtle" />}
				placeholder={
					currentWorkspaceId
						? "Search files, apps, work, and more, or type > for commands"
						: "Search pages, work, tedis, apps, and more…"
				}
			/>
			<CommandPalette.List>
				{unavailableResources.length > 0 ? (
					<Alert
						role="status"
						aria-label="Resource availability"
						variant="warning"
						className="mb-2"
					>
						<AlertTitle>
							{unavailableResources.length === resources.length
								? "Resources unavailable"
								: "Some resources unavailable"}
						</AlertTitle>
						<AlertDescription>
							Could not load:{" "}
							{unavailableResources.map(({ label }) => label).join(", ")}.
							{unavailableResources.some(({ cached }) => cached)
								? " Saved results may be out of date."
								: " Pages and available results still work."}
						</AlertDescription>
						<Button
							type="button"
							size="sm"
							variant="outline"
							className="mt-2 justify-self-start"
							disabled={retrying}
							onClick={retryFailedResources}
						>
							{retrying ? "Retrying resources…" : "Retry unavailable resources"}
						</Button>
					</Alert>
				) : null}
				{loadingResources ? (
					<div role="status" aria-label="Loading resources">
						<CommandPalette.Loading />
					</div>
				) : null}
				<CommandPalette.Results>
					{(group: PaletteGroup) => (
						<CommandPalette.Group key={group.id} items={group.items}>
							<CommandPalette.GroupLabel>
								{group.label}
							</CommandPalette.GroupLabel>
							<CommandPalette.Items>
								{(item: PaletteCommand) => {
									const Icon = item.icon;
									const target =
										item.workspace?.name ?? item.target ?? organizationName;
									const subtitle = [
										...new Set([target, ...item.description.split(" · ")]),
									]
										.filter(
											(part) =>
												part &&
												part !== item.title &&
												`Go to ${part}` !== item.title,
										)
										.join(" · ");
									return (
										<CommandPalette.Item
											key={item.id}
											disabled={item.disabled}
											onClick={() => select(item)}
											value={item}
										>
											{item.workspace ? (
												<EntityAvatar
													id={item.workspace.id}
													name={item.workspace.name}
													image={item.workspace.iconUrl}
													imageFit="contain"
													kind="workspace"
													role={
														item.workspace.visibility === "private"
															? "private"
															: undefined
													}
													className="size-6 rounded-md"
												/>
											) : (
												<Icon size={16} className="shrink-0 text-kumo-subtle" />
											)}
											<div className="min-w-0 flex-1">
												<div className="font-medium text-kumo-default">
													<Highlighted
														text={item.title}
														query={searchQuery}
														fuzzyTitle={item.fuzzyTitle}
													/>
												</div>
												<div className="type-tedix-caption truncate text-kumo-subtle">
													<Highlighted text={subtitle} query={searchQuery} />
												</div>
											</div>
											{item.shortcut ? <Kbd>{item.shortcut}</Kbd> : null}
										</CommandPalette.Item>
									);
								}}
							</CommandPalette.Items>
						</CommandPalette.Group>
					)}
				</CommandPalette.Results>
				{loadingResources ? null : (
					<CommandPalette.Empty>
						{commandsOnly
							? "No matching commands"
							: unavailableResources.length > 0
								? "No matches in available pages or resources"
								: "No matching pages or resources"}
					</CommandPalette.Empty>
				)}
			</CommandPalette.List>
			<CommandPalette.Footer>
				<span>
					{resultCount} {resultCount === 1 ? "result" : "results"}
				</span>
				{/* A phone has no Escape key, and with its keyboard open the search
				    covers the page behind it, so closing needs its own button. */}
				<Button
					className="sm:hidden"
					onClick={() => onOpenChange(false)}
					size="sm"
					variant="ghost"
				>
					Close
				</Button>
				<span className="flex items-center gap-3 max-sm:hidden">
					<span className="flex items-center gap-1">
						<Kbd>↑↓</Kbd> navigate
					</span>
					<span className="flex items-center gap-1">
						<Kbd>↵</Kbd> open
					</span>
					<span className="flex items-center gap-1">
						<Kbd>esc</Kbd> close
					</span>
				</span>
			</CommandPalette.Footer>
		</CommandPalette.Root>
	);
}

export {
	commandScore,
	createCommands,
	highlightParts,
	matchesCommand,
	pageCommands,
	rankCommands,
	workViewCommands,
};
