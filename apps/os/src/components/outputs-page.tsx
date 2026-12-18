import "./outputs-page.css";
import { NewResourceMenu } from "@/components/create-document-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Tabs, TabsList, TabsTrigger } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { OutputCard } from "@/components/output-card";
import { DeleteOutputDialog, RenameDialog } from "@/components/output-dialogs";
import {
	creatorLabel,
	initialLayout,
	KIND_FILTERS,
	type KindFilter,
	kindLabel,
	persistLayout,
} from "@/components/outputs-labels";
import {
	type ScopeFilter,
	ScopeSelect,
} from "@/components/outputs-scope-select";
import { useOutputsWebMcpTools } from "@/components/outputs-webmcp-tools";
import { ShareDialog } from "@/components/share-controls";
import { WorkspaceAppCard } from "@/components/workspace-app-cards";
import { useOsFormattingPreferences } from "@/lib/format";
import { getOsSurface } from "@/lib/os-navigation";
import { osQuery } from "@/lib/os-query-options";
import {
	canEditOutputs,
	outputOpenAffordance,
	READ_ONLY_OUTPUT_VIEW,
} from "@/lib/output-navigation";
import {
	activeOutputLibraryQueryOptions,
	archivedOutputLibraryQueryOptions,
} from "@/lib/query-options/workspaces";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { useLibraryApps } from "@/lib/use-library-apps";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useOutputLibraryMutations } from "@/lib/use-output-library-mutations";
import { List as ListIcon, SquaresFour } from "@phosphor-icons/react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { useEffect, useState } from "react";

const OUTPUT_LIBRARY_PAGE_SIZE = 20;

export function OutputsPage() {
	useOsFormattingPreferences();
	useOutputsWebMcpTools();
	const surface = getOsSurface("outputs");
	const EmptyIcon = SURFACE_ICONS.outputs;
	const navigate = useNavigate();
	const apps = useLibraryApps();
	// Until permissions load, nobody is promised editing or deleting.
	const permissions = useOsOperationalContext().data?.authority.permissions;
	const canEdit = canEditOutputs(permissions);
	const canDelete = permissions?.includes("os:admin") ?? false;
	const [query, setQuery] = useState("");
	const [kind, setKind] = useState<KindFilter>("all");
	const [scope, setScope] = useState<ScopeFilter>("all");
	const [layout, setLayout] = useState(initialLayout);
	const [visibleLimit, setVisibleLimit] = useState(OUTPUT_LIBRARY_PAGE_SIZE);
	const [shareTarget, setShareTarget] = useState<{
		item: OsOutputLibraryItem;
		trigger: HTMLButtonElement | null;
	} | null>(null);
	const [shareOpen, setShareOpen] = useState(false);
	useEffect(() => persistLayout(layout), [layout]);
	const outputLibraryOptions = activeOutputLibraryQueryOptions();
	const archivedLibraryOptions = archivedOutputLibraryQueryOptions();
	const activeOutputs = useQuery({
		...outputLibraryOptions,
		retry: false,
	});
	// Archived outputs load when someone opens the Archived tab.
	const archivedOutputs = useQuery({
		...archivedLibraryOptions,
		enabled: kind === "archived",
		retry: false,
	});
	const outputs = kind === "archived" ? archivedOutputs : activeOutputs;
	const trimmedQuery = query.trim();
	const serverSearch =
		outputs.data?.truncated && kind !== "app" && trimmedQuery.length <= 200
			? trimmedQuery
			: "";
	const [debouncedSearch, setDebouncedSearch] = useState("");
	useEffect(() => {
		const timeout = window.setTimeout(
			() => setDebouncedSearch(serverSearch),
			250,
		);
		return () => window.clearTimeout(timeout);
	}, [serverSearch]);
	const searchReady = serverSearch !== "" && serverSearch === debouncedSearch;
	const searchOptions =
		kind === "archived"
			? archivedOutputLibraryQueryOptions
			: activeOutputLibraryQueryOptions;
	const remoteSearch = useQuery({
		...searchOptions(debouncedSearch),
		enabled: searchReady,
		retry: false,
	});
	const remoteResults = searchReady ? remoteSearch.data : undefined;
	const searchPending =
		serverSearch !== "" && (!searchReady || remoteSearch.isPending);
	const searchFailed = searchReady && remoteSearch.isError;
	const {
		rename,
		archive,
		restoreOutput,
		isRestoring,
		remove,
		renameTarget,
		setRenameTarget,
		deleteTarget,
		setDeleteTarget,
		deleteDependents,
		setDeleteDependents,
	} = useOutputLibraryMutations(outputLibraryOptions, archivedLibraryOptions);
	const normalizedQuery = trimmedQuery.toLocaleLowerCase();
	const matchesSearch = (item: OsOutputLibraryItem) =>
		[
			item.output.title,
			item.workspace?.name ?? "",
			creatorLabel(item),
			item.output.kind,
		]
			.join(" ")
			.toLocaleLowerCase()
			.includes(normalizedQuery);
	const matchesScope = (item: OsOutputLibraryItem) =>
		scope === "all" || item.scope === scope;
	const matchesKind = (item: OsOutputLibraryItem) =>
		kind === "all" || kind === "archived" || item.output.kind === kind;
	const matchingApps = apps.items.filter(({ gadget, workspace }) =>
		`${gadget.name} ${gadget.description ?? ""} ${workspace.name} app`
			.toLocaleLowerCase()
			.includes(normalizedQuery),
	);
	const appsInScope = matchingApps.filter(
		(item) => scope === "all" || item.scope === scope,
	);
	const visibleApps = kind === "all" || kind === "app" ? appsInScope : [];
	const allItems = outputs.data?.items ?? [];
	// Local matches include workspace and creator labels; the server also
	// matches indexed content and can find files outside the loaded page.
	const matchesById = new Map(
		allItems.filter(matchesSearch).map((item) => [item.output.id, item]),
	);
	for (const item of remoteResults?.items ?? []) {
		matchesById.set(item.output.id, item);
	}
	const searchResults = [...matchesById.values()];
	const activeMatches =
		kind === "archived"
			? (activeOutputs.data?.items ?? []).filter(matchesSearch)
			: searchResults;
	const activeInScope = activeMatches.filter(matchesScope);
	const archivedMatches =
		kind === "archived"
			? searchResults
			: archivedOutputs.data?.items.filter(matchesSearch);
	const inKind = searchResults.filter(matchesKind);
	const visibleOutputs = inKind.filter(matchesScope);
	useEffect(() => {
		setVisibleLimit(OUTPUT_LIBRARY_PAGE_SIZE);
	}, [kind, normalizedQuery, scope]);
	const displayedOutputs = visibleOutputs.slice(0, visibleLimit);
	const displayedApps = visibleApps.slice(
		0,
		Math.max(0, visibleLimit - displayedOutputs.length),
	);
	const visibleCount = visibleApps.length + visibleOutputs.length;
	const displayedCount = displayedApps.length + displayedOutputs.length;
	const hasMoreOutputs = displayedCount < visibleCount;
	const hasFilters = Boolean(trimmedQuery) || scope !== "all";
	// Archived shows a count only once its list has loaded.
	const kindCounts = Object.fromEntries(
		KIND_FILTERS.map((filter) => [
			filter,
			filter === "archived"
				? archivedMatches?.filter(matchesScope).length
				: filter === "all"
					? activeInScope.length + appsInScope.length
					: filter === "app"
						? appsInScope.length
						: activeInScope.filter((item) => item.output.kind === filter)
								.length,
		]),
	) as Record<KindFilter, number | undefined>;
	const appsInKind = kind === "all" || kind === "app" ? matchingApps : [];
	const scopeCounts: Record<ScopeFilter, number> = {
		all: inKind.length + appsInKind.length,
		mine:
			inKind.filter((item) => item.scope === "mine").length +
			appsInKind.filter((item) => item.scope === "mine").length,
		organization:
			inKind.filter((item) => item.scope === "organization").length +
			appsInKind.filter((item) => item.scope === "organization").length,
	};
	// Slides say Edit only where the person builds in the workspace: a
	// view-only ("use") member is never promised editing.
	const slideWorkspaceIds = canEdit
		? [
				...new Set(
					displayedOutputs.flatMap((item) =>
						item.output.kind === "presentation" &&
						item.workspace?.status === "active"
							? [item.workspace.id]
							: [],
					),
				),
			]
		: [];
	const workspaceAccess = useQueries({
		queries: slideWorkspaceIds.map((workspaceId) =>
			osQuery.osCollaborators.access.queryOptions({
				input: { workspaceId },
				staleTime: 30_000,
				retry: false,
			}),
		),
	});
	const editableWorkspaceIds = new Set(
		slideWorkspaceIds.filter(
			(_, index) => workspaceAccess[index]?.data?.role === "build",
		),
	);
	const affordanceOf = (item: OsOutputLibraryItem) =>
		outputOpenAffordance(item, {
			canEdit: editableWorkspaceIds.has(item.workspace?.id ?? ""),
		});
	const openStandaloneOutput = (item: OsOutputLibraryItem) =>
		void navigate({
			to: "/outputs/$outputId",
			params: { outputId: item.output.id },
		});
	const openReadOnlyOutput = (item: OsOutputLibraryItem) =>
		void navigate({
			to: "/outputs/$outputId",
			params: { outputId: item.output.id },
			search: { view: READ_ONLY_OUTPUT_VIEW },
		});
	const openOutput = (item: OsOutputLibraryItem) => {
		const { target, openLabel } = affordanceOf(item);
		if (openLabel === "View") return openReadOnlyOutput(item);
		if (target.kind === "workspace") {
			void navigate({
				to: "/workspace/$workspaceId",
				params: { workspaceId: target.workspaceId },
				search: target.search,
			});
			return;
		}
		openStandaloneOutput(item);
	};
	const openWorkspace = (item: OsOutputLibraryItem) => {
		if (item.workspace)
			void navigate({
				to: "/workspace/$workspaceId",
				params: { workspaceId: item.workspace.id },
			});
	};

	return (
		<PageShell
			width="bleed"
			className="outputs-library"
			title={surface.label}
			description={surface.description}
			actions={
				<>
					<NewResourceMenu
						onAppCreated={(gadget) =>
							void navigate({
								to: "/workspace/$workspaceId",
								params: { workspaceId: gadget.workspaceId },
								search: {
									pane: "workpiece",
									workpiece: `gadget:${gadget.id}`,
								},
							})
						}
						onCreated={(output) => {
							if (output.workspaceId)
								void navigate({
									to: "/workspace/$workspaceId",
									params: { workspaceId: output.workspaceId },
									search: {
										pane: "workpiece",
										workpiece: `output:${output.id}`,
									},
								});
							else
								void navigate({
									to: "/outputs/$outputId",
									params: { outputId: output.id },
								});
						}}
					/>
					<SegmentedControl
						ariaLabel="Layout"
						iconOnly
						value={layout}
						onValueChange={setLayout}
						options={[
							{
								value: "list",
								label: "List view",
								icon: <ListIcon aria-hidden size={16} />,
							},
							{
								value: "grid",
								label: "Grid view",
								icon: <SquaresFour aria-hidden size={16} />,
							},
						]}
					/>
				</>
			}
		>
			<ListLayout
				toolbarProps={{
					"aria-label": "File library controls",
					className: "lg:flex-col lg:items-stretch",
				}}
				toolbar={
					<>
						<div className="flex w-full min-w-0 flex-wrap items-center gap-2">
							<SearchInput
								containerClassName="min-w-40 flex-1 sm:max-w-xs"
								aria-label="Search files"
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								placeholder="Search files"
							/>
							<ScopeSelect
								value={scope}
								counts={scopeCounts}
								onChange={setScope}
							/>
						</div>
						<Tabs
							className="w-full min-w-0 max-w-full shrink"
							value={kind}
							onValueChange={(value) => setKind(value as KindFilter)}
						>
							<TabsList aria-label="Filter by type" variant="filter">
								{KIND_FILTERS.map((filter) => (
									<TabsTrigger key={filter} value={filter} className="group">
										<span className="flex items-center gap-1.5">
											<span>{kindLabel(filter)} </span>
											<span className="tabular-nums text-kumo-inactive group-aria-selected:text-kumo-subtle">
												{kindCounts[filter]}
											</span>
										</span>
									</TabsTrigger>
								))}
							</TabsList>
						</Tabs>
					</>
				}
			>
				{(kind === "all" || kind === "app") && apps.failed && (
					<LoadError title="Apps are unavailable" onRetry={apps.retry} />
				)}
				{(kind === "all" || kind === "app") && apps.truncated && (
					<Text role="label" tone="secondary">
						Showing apps from the loaded workspaces. Open a workspace to see its
						full library.
					</Text>
				)}
				{searchFailed && (
					<LoadError
						title="File search could not be completed"
						error={remoteSearch.error}
						onRetry={() => remoteSearch.refetch()}
						retrying={remoteSearch.isFetching}
					/>
				)}
				<ListState
					query={{
						...outputs,
						isPending:
							outputs.isPending || (searchPending && visibleCount === 0),
					}}
					label="files"
					isEmpty={
						visibleOutputs.length === 0 &&
						visibleApps.length === 0 &&
						!apps.pending &&
						!searchFailed
					}
					empty={
						<ListEmpty
							icon={<EmptyIcon size={20} />}
							title={
								hasFilters
									? "No matching files"
									: kind === "archived"
										? "No archived files"
										: kind === "all"
											? "No files yet"
											: `No ${kindLabel(kind).toLowerCase()} yet`
							}
							description={
								hasFilters
									? "Try a different search or sharing filter."
									: kind === "archived"
										? "Files you archive appear here, and you can restore them from the ⋯ menu."
										: "Use New to create a file, or open a workspace to browse what’s there."
							}
							action={
								hasFilters ? (
									<Button
										variant="outline"
										size="sm"
										onClick={() => {
											setQuery("");
											setScope("all");
										}}
									>
										Clear filters
									</Button>
								) : null
							}
						/>
					}
				>
					{visibleOutputs.length > 0 || visibleApps.length > 0 ? (
						<ul
							className={
								layout === "grid"
									? "output-library-items m-0 grid grid-cols-1 list-none gap-4 p-0 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4"
									: "output-library-items m-0 grid grid-cols-1 list-none gap-1 p-0"
							}
						>
							{displayedOutputs.map((item) => (
								<OutputCard
									key={item.output.id}
									item={item}
									layout={layout}
									affordance={affordanceOf(item)}
									onOpen={() => openOutput(item)}
									onOpenStandalone={() => openStandaloneOutput(item)}
									onOpenReadOnly={() => openReadOnlyOutput(item)}
									onOpenWorkspace={() => openWorkspace(item)}
									onRename={() => {
										rename.reset();
										setRenameTarget(item);
									}}
									onShare={(trigger) => {
										setShareTarget({ item, trigger });
										setShareOpen(true);
									}}
									onArchive={() => {
										if (!archive.isPending)
											archive.mutate({ outputId: item.output.id });
									}}
									onRestore={() => restoreOutput(item.output.id)}
									restoreDisabled={isRestoring}
									onDelete={
										canDelete
											? () => {
													remove.reset();
													setDeleteDependents([]);
													setDeleteTarget(item);
												}
											: undefined
									}
								/>
							))}
							{displayedApps.map(({ gadget, workspace }) => (
								<li key={`app:${gadget.id}`} className="min-w-0">
									<WorkspaceAppCard
										workspaceId={workspace.id}
										gadget={gadget}
										selected={false}
										layout={layout}
										onOpen={() =>
											void navigate({
												to: "/workspace/$workspaceId",
												params: { workspaceId: workspace.id },
												search: {
													pane: "workpiece",
													workpiece: `gadget:${gadget.id}`,
												},
											})
										}
									/>
								</li>
							))}
						</ul>
					) : null}
				</ListState>
				{visibleCount > OUTPUT_LIBRARY_PAGE_SIZE ? (
					<div
						className="flex min-h-11 items-center justify-between gap-3 border-kumo-hairline border-t pt-3"
						aria-live="polite"
					>
						<Text role="label" tone="secondary">
							Showing {displayedCount} of {visibleCount} items
						</Text>
						{hasMoreOutputs ? (
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() =>
									setVisibleLimit((limit) => limit + OUTPUT_LIBRARY_PAGE_SIZE)
								}
							>
								Show more
							</Button>
						) : null}
					</div>
				) : null}
				{(serverSearch ? remoteResults?.truncated : outputs.data?.truncated) ? (
					<Text role="label" tone="secondary" className="text-center">
						{serverSearch
							? "More files match. Refine your search to narrow the results."
							: "Showing the 200 most recently updated files."}
					</Text>
				) : null}
			</ListLayout>
			<RenameDialog
				item={renameTarget}
				busy={rename.isPending}
				onClose={() => setRenameTarget(null)}
				onSave={(title) =>
					renameTarget &&
					rename.mutate({ outputId: renameTarget.output.id, title })
				}
			/>
			<DeleteOutputDialog
				item={deleteTarget}
				dependents={deleteDependents}
				busy={remove.isPending}
				onClose={() => {
					setDeleteTarget(null);
					setDeleteDependents([]);
				}}
				onConfirm={() =>
					deleteTarget &&
					remove.mutate({
						outputId: deleteTarget.output.id,
						acknowledgeDependents:
							deleteDependents.length > 0
								? deleteDependents.map((dependent) => dependent.key)
								: undefined,
					})
				}
			/>
			{shareTarget ? (
				<ShareDialog
					outputId={shareTarget.item.output.id}
					currentRevisionId={shareTarget.item.output.currentRevisionId}
					resourceName={shareTarget.item.output.title}
					finalFocus={shareTarget.trigger}
					open={shareOpen}
					onOpenChange={setShareOpen}
					onOpenChangeComplete={(open) => !open && setShareTarget(null)}
				/>
			) : null}
		</PageShell>
	);
}
