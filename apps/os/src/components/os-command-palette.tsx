import { searchWords } from "@tedix/api-contract/utils/search-words";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import type { AppStarterSummary } from "@tedix/api-contract/schemas/os-blueprint-management";
import { AppWindow } from "@phosphor-icons/react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CreateOutputAppDialog } from "@/components/create-doc-app-dialog";
import { BrowseWorkspaceApps } from "@/components/browse-workspace-apps";
import { CommandPalette } from "@/components/kumo/command-palette";
import { NewTaskDialog } from "@/components/new-task-dialog";
import { OsCommandPaletteContent } from "@/components/os-command-palette-content";
import {
	OsCommandPaletteFilters,
	type PaletteDate,
} from "@/components/os-command-palette-filters";
import { ShortcutsDialog } from "@/components/shortcuts-dialog";
import {
	PALETTE_LIST_LIMIT,
	PALETTE_RECENT_LIMIT,
	rankCommands,
	type PaletteCommand,
	type PaletteCreateKind,
	type PaletteGroup,
	type WorkspacePaletteActions,
} from "@/components/os-command-palette-search";
import { useCommandPaletteGroups } from "@/components/use-command-palette-groups";
import { useCommandPaletteSources } from "@/components/use-command-palette-sources";
import { WorkspaceFormDialog } from "@/components/workspace-form-dialog";
import { canvasDocKey } from "@/lib/canvas-search";
import { desktopShell } from "@/lib/desktop-shell";
import { usesAppleKeyboard } from "@/lib/keyboard";
import { matchOsPage } from "@/lib/os-navigation";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function OsCommandPalette({
	open,
	onOpenChange,
	returnFocusTo,
	workspaceActions,
	workspaceName,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocusTo?: HTMLElement | null;
	workspaceActions?: WorkspacePaletteActions;
	workspaceName?: string;
}) {
	const organization = useOsOperationalContext().data?.organization;
	const organizationName = organization?.name ?? "Organization";
	const onMac = Boolean(desktopShell());
	const navigate = useNavigate();
	const pathname = useLocation({ select: (location) => location.pathname });
	const [query, setQuery] = useState("");
	const [filtersOpen, setFiltersOpen] = useState(false);
	const [maker, setMaker] = useState<SearchCreation["maker"]>();
	const [created, setCreated] = useState<PaletteDate>();
	const [finished, setFinished] = useState<PaletteDate>();
	const clearFilters = () => {
		setMaker(undefined);
		setCreated(undefined);
		setFinished(undefined);
	};
	// A "New …" command hides the search and shows its dialog in the same
	// place, so the page that opened the palette needs no dialog of its own.
	const [creating, setCreating] = useState<PaletteCreateKind | null>(null);
	const [browsingApps, setBrowsingApps] = useState<{
		starter?: AppStarterSummary;
	} | null>(null);
	const [chatShortcutsOpen, setChatShortcutsOpen] = useState(false);
	const showChatShortcuts = useCallback(() => setChatShortcutsOpen(true), []);
	const currentPage = matchOsPage(pathname);
	const currentWorkspaceId =
		currentPage?.page.id === "workspace"
			? currentPage.params.workspaceId
			: undefined;
	// The shell mounts the palette on demand, without a Kumo Dialog.Trigger.
	const [returnFocus] = useState(() =>
		returnFocusTo === undefined && typeof document !== "undefined"
			? document.activeElement
			: returnFocusTo,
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
	const sources = useCommandPaletteSources({
		open,
		query,
		currentWorkspaceId,
		organizationId: organization?.id,
		creation:
			maker || created
				? {
						maker,
						createdFrom: created?.from,
						createdBefore: created?.before,
					}
				: undefined,
		completion: finished && {
			completedFrom: finished.from,
			completedBefore: finished.before,
		},
	});
	const {
		commandsOnly,
		filtering,
		searchQuery,
		appStarters,
		lastOpenedAt,
		resources,
		loadingResources,
		chatsPartlySearched,
		unavailableResources,
		retrying,
		retryFailedResources,
	} = sources;
	const groups = useCommandPaletteGroups({
		sources,
		currentWorkspaceId,
		pathname,
		onMac,
		workspaceActions,
		workspaceName,
		startCreating: setCreating,
		showChatShortcuts,
	});

	const filteredGroups = useMemo(() => {
		if (commandsOnly) {
			return groups
				.filter((group) => group.id === "commands")
				.map((group) => ({
					...group,
					items: rankCommands(group.items, searchQuery, undefined, false),
				}))
				.filter((group) => group.items.length > 0);
		}
		if (filtering) {
			return groups
				.filter(
					(group) =>
						["outputs", "work-items", "chats"].includes(group.id) &&
						group.items.length > 0,
				)
				.map((group) => ({
					...group,
					items: rankCommands(group.items, searchQuery),
				}));
		}
		const browse: PaletteCommand = {
			id: "browse-workspace-apps",
			title: "Browse workspace apps",
			target: "Workspace apps",
			description: "Preview and add a starter to a workspace",
			icon: AppWindow,
			run: () => setBrowsingApps({}),
		};
		if (searchWords(searchQuery).length === 0) {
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
				{
					id: "app-starters",
					label: "Workspace app starters",
					items: [browse],
				},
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
		// Searching Brain is the next step when nothing above is right.
		const items = [
			...rankCommands(
				[
					browse,
					...groups.flatMap((group) =>
						group.id === "brain" ? [] : group.items,
					),
				],
				searchQuery,
				lastOpenedAt,
			),
			...groups
				.filter((group) => group.id === "brain")
				.flatMap((group) => group.items),
		];
		const nothing = items.every((item) => item.id === "search-brain");
		return [
			{
				id: "app-starters",
				label: "Workspace app starters",
				items: appStarters.map((starter): PaletteCommand => ({
					id: `preview-workspace-app:${starter.id}`,
					title: starter.name,
					target: "Workspace app starter",
					description: starter.description ?? "Preview and add to a workspace",
					icon: AppWindow,
					serverMatch: true,
					run: () => setBrowsingApps({ starter }),
				})),
			},
			{ id: "matches", label: nothing ? "Next step" : "Results", items },
		].filter((group) => group.items.length > 0);
	}, [
		appStarters,
		commandsOnly,
		currentWorkspaceId,
		filtering,
		groups,
		lastOpenedAt,
		searchQuery,
	]);
	// The offer to search Brain is a next step, not a result.
	const resultCount = filteredGroups.reduce(
		(sum, group) =>
			sum + group.items.filter((item) => item.id !== "search-brain").length,
		0,
	);

	const select = (command: PaletteCommand) => {
		if (command.disabled) return;
		setQuery("");
		clearFilters();
		if (
			command.id.startsWith("create-") ||
			command.id === "chat-shortcuts" ||
			command.id === "browse-workspace-apps" ||
			command.id.startsWith("preview-workspace-app:")
		) {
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

	if (browsingApps)
		return (
			<BrowseWorkspaceApps
				currentWorkspaceId={currentWorkspaceId}
				starter={browsingApps.starter}
				onClose={() => {
					setBrowsingApps(null);
					onOpenChange(false);
				}}
			/>
		);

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
	if (creating === "task") return <NewTaskDialog onClose={finishCreating} />;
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

	const macKeys = usesAppleKeyboard();
	const mod = macKeys ? "⌘" : "Ctrl";
	const option = macKeys ? "⌥" : "Alt";
	if (chatShortcutsOpen)
		return (
			<ShortcutsDialog
				open={open}
				onOpenChange={(nextOpen) => {
					if (nextOpen) return;
					setChatShortcutsOpen(false);
					onOpenChange(false);
				}}
				title="Chat shortcuts"
				description="Switch chats in the Chat directory and control messages from the chat."
				shortcuts={[
					{ keys: [`${mod}+K`], does: "Open the command palette" },
					{
						keys: [`${mod}+1–9`],
						does: `Open the first nine chats (Desktop only). Hold ${mod} to show numbers.`,
					},
					{ keys: [`${option}+Shift+↑`], does: "Previous chat" },
					{ keys: [`${option}+Shift+↓`], does: "Next chat" },
					{ keys: ["Enter"], does: "Send a message" },
					{ keys: ["Shift+Enter"], does: "Add a line" },
					{
						keys: [`${mod}+Enter`],
						does: "Use the other send mode while the agent works",
					},
					{
						keys: [`${option}+↑`],
						does: "Edit your latest waiting follow-up from an empty message box",
					},
					{
						keys: [`${mod}+Shift+Enter`],
						does: "Send your oldest waiting follow-up now",
					},
					{
						keys: ["Esc"],
						does: "Stop the reply when no menu, dialog, or panel is open",
					},
					{ keys: [`${mod}+Shift+M`], does: "Choose the model" },
					{ keys: [`${mod}+Shift+E`], does: "Choose model effort" },
					{ keys: [`${mod}+Shift+A`], does: "Choose the approval mode" },
					{
						keys: ["/", "$"],
						does: "Find a skill, or a command at the start of a message",
					},
					{ keys: [":"], does: "Insert a skill’s instructions by its name" },
					{
						keys: ["@"],
						does: "Mention a person, a tedi, another chat, a project or a model",
					},
					{ keys: [`${mod}+S`], does: "Stash or restore a draft" },
					{
						keys: [`${mod}+B`],
						does: "Toggle Files in a workspace when not typing",
					},
				]}
			/>
		);

	return (
		<CommandPalette.Root<PaletteGroup, PaletteCommand>
			filter={() => true}
			getSelectableItems={(items) => items.flatMap((group) => group.items)}
			itemToStringValue={(group) => group.label}
			items={filteredGroups.map((group) => ({
				...group,
				items: group.items.flatMap((item) =>
					item.newerMessages ? [item, item.newerMessages] : [item],
				),
			}))}
			onOpenChange={(nextOpen) => {
				onOpenChange(nextOpen);
				if (!nextOpen) {
					setQuery("");
					clearFilters();
					setFiltersOpen(false);
				}
			}}
			onSelect={select}
			onValueChange={setQuery}
			open={open}
			value={query}
		>
			<OsCommandPaletteContent
				currentWorkspaceId={currentWorkspaceId}
				organizationName={organizationName}
				searchQuery={searchQuery}
				commandsOnly={commandsOnly}
				filtering={filtering}
				filtersOpen={filtersOpen}
				toggleFilters={() => setFiltersOpen(!filtersOpen)}
				filters={
					filtersOpen && !commandsOnly ? (
						<OsCommandPaletteFilters
							organizationId={organization?.id}
							maker={maker}
							created={created}
							finished={finished}
							onMaker={setMaker}
							onCreated={setCreated}
							onFinished={setFinished}
							onClear={clearFilters}
						/>
					) : null
				}
				resourceCount={resources.length}
				unavailableResources={unavailableResources}
				retrying={retrying}
				retryFailedResources={retryFailedResources}
				loadingResources={loadingResources}
				chatsPartlySearched={chatsPartlySearched}
				resultCount={resultCount}
				select={select}
				onClose={() => onOpenChange(false)}
			/>
		</CommandPalette.Root>
	);
}
