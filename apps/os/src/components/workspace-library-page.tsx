import { errorMessage } from "../lib/orpc-error";
import { WorkspaceMutedIcon } from "@/components/workspace-muted-icon";
import { WithTooltip } from "@/components/kumo/tooltip";
import { WorkspaceUnreadBadge } from "@/components/workspace-unread-badge";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { WorkspaceListRow } from "./workspace-list-row";
import { EntityAvatar } from "@/shared/entity-avatar";
import { cn } from "@/lib/utils";
import {
	Archive,
	Clock,
	Lock,
	Question,
	SquaresFour,
	Star,
	Trash,
} from "@phosphor-icons/react";
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CanvasWorkspaceControls } from "@/components/canvas-workspace-controls";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import {
	Collection,
	Page,
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
	PageToolbar,
} from "@/components/kumo/page";
import { getOsSurface } from "@/lib/os-navigation";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { ListEmpty, ListState } from "@/components/list-state";
import { SharedWorkspacesList } from "@/components/shared-workspaces-list";
import { WorkspaceDeleteDialog } from "@/components/workspace-delete-dialog";
import { WorkspaceRowMenu } from "@/components/workspace-row-menu";
import { WorkspaceTemplateStarters } from "@/components/workspace-template-starters";
import { ArchivedApps } from "@/components/archived-apps";
import {
	activeWorkspacesQueryOptions,
	archivedWorkspacesQueryOptions,
	osQuery,
	osQueryKeys,
	workspacePreferencesQueryOptions,
} from "@/lib/os-query-options";
import { absoluteTime, formatDateTime } from "@/lib/time";
import { useSetWorkspaceFavorite } from "@/lib/workspace-favorite";
import {
	formatWorkspaceLastUsed,
	groupWorkspaceLibrary,
	workspaceDescriptionForDisplay,
	workspaceLastUsedAt,
} from "@/lib/workspace-library";
import { type ReactNode, useEffect, useRef, useState } from "react";

/** Initial workspace window; larger loaded libraries expand in 15-row steps. */
const WORKSPACES_VISIBLE_PAGE_SIZE = 15;

type LibraryView = "active" | "archived";

const LIBRARY_VIEWS = [
	{ value: "active", label: "Active" },
	{ value: "archived", label: "Archived" },
] as const;

export function WorkspaceLibraryPage({
	initialView = "active",
}: {
	/** The list an address such as `/workspaces?view=archived` opens on. */
	initialView?: LibraryView;
}) {
	const navigate = useNavigate();
	const surface = getOsSurface("workspaces");
	const queryClient = useQueryClient();
	const [view, setView] = useState<LibraryView>(initialView);
	const [search, setSearch] = useState("");
	const [restoredAt, setRestoredAt] = useState<ReadonlyMap<string, string>>(
		new Map(),
	);
	const favoriteInFlight = useRef(false);
	const [visibleLimit, setVisibleLimit] = useState(
		WORKSPACES_VISIBLE_PAGE_SIZE,
	);
	// The list query carries the debounced search so matching runs server-side
	// across every workspace the member can open, not only the loaded page.
	const [debouncedSearch, setDebouncedSearch] = useState("");
	useEffect(() => {
		const timeout = window.setTimeout(() => setDebouncedSearch(search), 250);
		return () => window.clearTimeout(timeout);
	}, [search]);
	const normalizedSearch = debouncedSearch.trim() || undefined;
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(normalizedSearch),
		placeholderData: keepPreviousData,
	});
	// Only a search the server has answered may claim "no match"; while the
	// debounce or the request is still open the loaded rows keep filtering.
	const searchSettled =
		search.trim() === debouncedSearch.trim() && !workspaces.isFetching;
	const preferences = useQuery(workspacePreferencesQueryOptions());
	const [favoriteRefreshFailed, setFavoriteRefreshFailed] = useState(false);
	const favorite = useSetWorkspaceFavorite({
		onSettled: () => {
			favoriteInFlight.current = false;
		},
		onRefreshFailed: () => setFavoriteRefreshFailed(true),
	});
	const favoritesKnown = preferences.isSuccess && !favoriteRefreshFailed;
	const retryFavorites = async () => {
		const result = await preferences.refetch();
		if (result.isSuccess) setFavoriteRefreshFailed(false);
	};
	const groups = groupWorkspaceLibrary(
		workspaces.data?.items ?? [],
		preferences.data?.items ?? [],
		search,
	);
	const displayedWorkspaces = groups.all.slice(0, visibleLimit);
	const changeSearch = (value: string) => {
		setVisibleLimit(WORKSPACES_VISIBLE_PAGE_SIZE);
		setSearch(value);
	};

	return (
		<Page width="bleed">
			<div className="grid min-w-0 gap-4">
				<PageHeader>
					<PageHeading>
						<PageTitle>{surface.label}</PageTitle>
						<PageDescription>{surface.description}</PageDescription>
					</PageHeading>
					<PageActions>
						<CanvasWorkspaceControls
							onArchived={() => undefined}
							onSelected={(workspaceId) =>
								void navigate({
									to: "/workspace/$workspaceId",
									params: { workspaceId },
								})
							}
						/>
					</PageActions>
				</PageHeader>

				<PageToolbar
					appearance="inline"
					className="sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
				>
					<SegmentedControl
						ariaLabel="Workspace status"
						className="shrink-0"
						compact
						onValueChange={(next) => {
							changeSearch("");
							setView(next);
						}}
						options={LIBRARY_VIEWS}
						value={view}
					/>
					{view === "active" &&
					workspaces.data &&
					(workspaces.data.items.length > 0 || normalizedSearch) ? (
						<div className="w-full sm:w-80">
							<SearchInput
								aria-label="Search workspaces"
								containerClassName="w-full"
								onChange={(event) => changeSearch(event.target.value)}
								placeholder="Search workspaces…"
								value={search}
							/>
						</div>
					) : null}
				</PageToolbar>
			</div>

			{view === "active" ? <SharedWorkspacesList /> : null}
			{view === "archived" ? (
				<>
					<ArchivedWorkspaces
						restoredAt={restoredAt}
						onRestored={(id, updatedAt) =>
							setRestoredAt((previous) => new Map(previous).set(id, updatedAt))
						}
					/>
					<ArchivedApps />
				</>
			) : null}
			{view === "active" &&
			(preferences.isError || favoriteRefreshFailed || favorite.isError) ? (
				<div className="grid gap-4" aria-live="polite">
					{preferences.isError || favoriteRefreshFailed ? (
						<LoadError
							title={
								<>
									{favoriteRefreshFailed
										? "Favorite saved; favorites could not refresh"
										: "Favorites are unavailable"}
								</>
							}
							error={preferences.error}
							onRetry={() => void retryFavorites()}
							retrying={preferences.isFetching}
							help="Favorite state is unverified. You can still open workspaces."
						/>
					) : null}
					{favorite.isError ? (
						<Alert variant="destructive">
							<AlertTitle>Could not save favorite</AlertTitle>
							<AlertDescription className="break-words">
								{errorMessage(
									favorite.error,
									"The favorite could not be saved. Try again.",
								)}
							</AlertDescription>
						</Alert>
					) : null}
				</div>
			) : null}
			{view === "active" ? (
				<ListState
					query={workspaces}
					label="workspaces"
					rows={4}
					isEmpty={workspaces.data?.items.length === 0 && !normalizedSearch}
					empty={
						<>
							<ListEmpty
								icon={<SquaresFour size={20} />}
								title={
									workspaces.data?.truncated
										? "No workspaces in this loaded page"
										: "No workspaces yet"
								}
								description={
									workspaces.data?.truncated
										? "More workspaces may exist beyond this page."
										: "Create a workspace, or start from one of the templates below."
								}
								action={
									<Button
										onClick={() => void navigate({ to: "/blueprints" })}
										size="sm"
										variant="outline"
									>
										Browse templates
									</Button>
								}
							/>
							{workspaces.data?.truncated ? null : (
								<WorkspaceTemplateStarters
									onCreated={(workspaceId) =>
										void navigate({
											to: "/workspace/$workspaceId",
											params: { workspaceId },
										})
									}
								/>
							)}
						</>
					}
				>
					{() =>
						workspaces.data ? (
							<div className="grid gap-4">
								{groups.all.length > 0 ? (
									<>
										<Collection
											aria-label="Workspaces"
											appearance="inline"
											className="-mx-2 gap-0.5 divide-y-0"
										>
											{displayedWorkspaces.map(({ workspace, preference }) => {
												const lastUsedAt = workspaceLastUsedAt({
													workspace,
													preference,
												});
												const lastOpened = lastUsedAt
													? formatWorkspaceLastUsed(lastUsedAt)
													: null;
												const lastOpenedTitle = lastUsedAt
													? `${preference?.lastOpenedAt ? "Last opened" : "Last changed"} ${absoluteTime(lastUsedAt)}`
													: undefined;
												const togglePin = () => {
													if (!favoritesKnown || favoriteInFlight.current)
														return;
													favoriteInFlight.current = true;
													favorite.mutate({
														workspaceId: workspace.id,
														favorite: !(preference?.favorite ?? false),
													});
												};
												return (
													<WorkspaceRowMenu
														key={workspace.id}
														workspace={workspace}
														pin={{
															pinned: preference?.favorite ?? false,
															disabled: !favoritesKnown || favorite.isPending,
															onToggle: togglePin,
														}}
														buttonClassName="relative z-10 text-kumo-subtle"
														render={
															<WorkspaceListRow className="relative gap-1 rounded-lg p-0 pe-2 hover:bg-kumo-tint has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-kumo-focus has-[a:focus-visible]:ring-inset" />
														}
													>
														{/* The link's overlay covers the whole row, date included;
													    the favorite button sits above it as its own control. */}
														<Link
															className="static grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-2.5 text-left after:absolute after:inset-0 after:rounded-lg after:content-[''] hover:bg-transparent focus-visible:ring-0"
															href={`/workspace/${workspace.id}`}
															variant="collection"
														>
															<WorkspaceIdentity
																workspace={workspace}
																description={workspaceDescriptionForDisplay(
																	workspace.description,
																)}
																meta={
																	lastOpened ? (
																		<LastOpened
																			className="sm:hidden"
																			title={lastOpenedTitle}
																			value={lastOpened}
																		/>
																	) : null
																}
															/>
															{lastOpened ? (
																<LastOpened
																	className="max-sm:hidden"
																	title={lastOpenedTitle}
																	value={lastOpened}
																/>
															) : null}
														</Link>
														<WithTooltip
															label={
																favoritesKnown
																	? `${preference?.favorite ? "Remove from" : "Add to"} favorites`
																	: "Favorite state is unverified"
															}
														>
															<Button
																aria-label={
																	favoritesKnown
																		? `${preference?.favorite ? "Remove" : "Add"} ${workspace.name} ${preference?.favorite ? "from" : "to"} favorites`
																		: `Favorites unavailable for ${workspace.name}`
																}
																aria-pressed={
																	favoritesKnown
																		? (preference?.favorite ?? false)
																		: undefined
																}
																disabled={!favoritesKnown || favorite.isPending}
																className={cn(
																	"relative z-10 shrink-0",
																	favoritesKnown && preference?.favorite
																		? "text-kumo-link"
																		: "text-kumo-subtle",
																)}
																onClick={togglePin}
																size="icon-sm"
																variant="ghost"
															>
																{favoritesKnown ? (
																	<Star
																		size={16}
																		weight={
																			preference?.favorite ? "fill" : "regular"
																		}
																	/>
																) : (
																	<Question size={16} />
																)}
															</Button>
														</WithTooltip>
													</WorkspaceRowMenu>
												);
											})}
										</Collection>
										{groups.all.length > WORKSPACES_VISIBLE_PAGE_SIZE ? (
											<div
												aria-live="polite"
												className="flex flex-col items-center justify-between gap-2 sm:flex-row"
											>
												<Text as="p" role="label" tone="secondary">
													Showing {displayedWorkspaces.length} of{" "}
													{groups.all.length} workspaces
												</Text>
												{displayedWorkspaces.length < groups.all.length ? (
													<Button
														className="w-full sm:w-auto"
														onClick={() =>
															setVisibleLimit((limit) =>
																Math.min(
																	limit + WORKSPACES_VISIBLE_PAGE_SIZE,
																	groups.all.length,
																),
															)
														}
														variant="outline"
													>
														Show more
													</Button>
												) : null}
											</div>
										) : null}
									</>
								) : workspaces.isSuccess && searchSettled ? (
									<ListEmpty
										title="No matching workspaces"
										description={`No workspaces match “${normalizedSearch ?? search.trim()}”. Try another name, or clear the search.`}
									/>
								) : null}
								{workspaces.data.truncated ? (
									<Text role="body" tone="secondary" className="m-0">
										Showing the first {workspaces.data.items.length}{" "}
										{workspaces.data.items.length === 1
											? "workspace"
											: "workspaces"}
										{" — more exist beyond this page."}
									</Text>
								) : null}
							</div>
						) : null
					}
				</ListState>
			) : null}
		</Page>
	);
}

/**
 * Archived workspaces: the way back, or the way out. Archiving changes only
 * the workspace's own status, so a restore returns its outputs, gadgets and
 * resources as they were; Delete permanently removes a test workspace for
 * good. The shared `workspaces()` key refreshes every list at once.
 */
function ArchivedWorkspaces({
	restoredAt,
	onRestored,
}: {
	restoredAt: ReadonlyMap<string, string>;
	onRestored: (id: string, updatedAt: string) => void;
}) {
	const queryClient = useQueryClient();
	const archived = useQuery(archivedWorkspacesQueryOptions());
	const [restoreRefreshFailed, setRestoreRefreshFailed] = useState(false);
	const restoreInFlight = useRef(false);
	const [deleting, setDeleting] = useState<OsWorkspace | null>(null);
	const [deletedName, setDeletedName] = useState<string | null>(null);
	const restore = useMutation({
		...osQuery.osWorkspaces.workspaces.restore.mutationOptions(),
		onSettled: () => {
			restoreInFlight.current = false;
		},
		onSuccess: async ({ workspace }, variables) => {
			onRestored(variables.workspaceId, workspace.updatedAt);
			try {
				queryClient.setQueryData(
					archivedWorkspacesQueryOptions().queryKey,
					(previous) =>
						previous
							? {
									...previous,
									items: previous.items.filter(
										(workspace) => workspace.id !== variables.workspaceId,
									),
								}
							: previous,
				);
				await queryClient.invalidateQueries(
					{ queryKey: osQueryKeys.workspaces() },
					{ throwOnError: true },
				);
				setRestoreRefreshFailed(false);
			} catch {
				setRestoreRefreshFailed(true);
			}
		},
	});
	const retryArchive = async () => {
		const result = await archived.refetch();
		if (result.isSuccess) setRestoreRefreshFailed(false);
	};

	const visibleArchived =
		archived.data?.items.filter((workspace) => {
			const confirmedRestore = restoredAt.get(workspace.id);
			return (
				!confirmedRestore ||
				Date.parse(workspace.updatedAt) > Date.parse(confirmedRestore)
			);
		}) ?? [];
	if (archived.isPending) return <ListSkeleton rows={4} />;

	return (
		<div className="grid gap-4">
			{archived.isError || restoreRefreshFailed ? (
				<LoadError
					title={
						<>
							{restoreRefreshFailed
								? "Workspace restored; some workspace lists could not refresh"
								: archived.data
									? "Archived workspaces could not refresh"
									: "Archived workspaces are unavailable"}
						</>
					}
					error={archived.error}
					onRetry={() => void retryArchive()}
					retrying={archived.isFetching}
					help={
						archived.data ? "Showing previously loaded workspaces." : undefined
					}
				/>
			) : null}
			{deletedName ? (
				<Text role="body" tone="secondary" aria-live="polite">
					{deletedName} was deleted permanently.
				</Text>
			) : null}
			{restore.isSuccess && !restoreRefreshFailed ? (
				<Text role="body" tone="secondary">
					Workspace restored.
				</Text>
			) : null}
			{archived.isSuccess &&
			!restoreRefreshFailed &&
			archived.data.items.length === 0 ? (
				<Empty
					appearance="quiet"
					icon={<Archive size={20} />}
					title={
						archived.data.truncated
							? "No archived workspaces in this loaded page"
							: "No archived workspaces"
					}
					description={
						archived.data.truncated
							? "More archived workspaces may exist beyond this page."
							: "Archived workspaces appear here. Restore one with its documents and apps, or delete it permanently."
					}
				></Empty>
			) : null}
			{restore.isError ? (
				<Alert variant="destructive">
					<AlertTitle>Could not restore the workspace</AlertTitle>
					<AlertDescription>
						{errorMessage(
							restore.error,
							"The workspace could not be restored. Try again.",
						)}
					</AlertDescription>
				</Alert>
			) : null}
			{restoredAt.size > 0 && visibleArchived.length === 0 ? (
				<Text role="body" tone="secondary">
					Restored workspaces are no longer in this archive list.
				</Text>
			) : null}
			{visibleArchived.length > 0 ? (
				<Collection aria-label="Archived workspaces">
					{visibleArchived.map((workspace) => {
						const restoring =
							restore.isPending &&
							restore.variables?.workspaceId === workspace.id;
						return (
							<WorkspaceListRow key={workspace.id}>
								<WorkspaceIdentity
									workspace={workspace}
									description={`Archived ${formatDateTime(new Date(workspace.updatedAt), { dateStyle: "medium" })}`}
								/>
								<Button
									aria-label={`Delete ${workspace.name} permanently`}
									disabled={restoring || archived.isError}
									onClick={() => setDeleting(workspace)}
									size="sm"
									variant="ghost"
									className="shrink-0 text-kumo-danger"
								>
									<Trash size={14} aria-hidden="true" />
									<span className="max-sm:sr-only">Delete permanently</span>
								</Button>
								<Button
									aria-label={`Restore ${workspace.name}`}
									disabled={
										restore.isPending ||
										restoreRefreshFailed ||
										archived.isError
									}
									onClick={() => {
										if (restoreInFlight.current) return;
										restoreInFlight.current = true;
										restore.mutate({ workspaceId: workspace.id });
									}}
									size="sm"
									variant="outline"
								>
									{restoring ? "Restoring…" : "Restore"}
								</Button>
							</WorkspaceListRow>
						);
					})}
				</Collection>
			) : null}
			{deleting ? (
				<WorkspaceDeleteDialog
					key={deleting.id}
					workspace={deleting}
					open
					onOpenChange={(open) => {
						if (!open) setDeleting(null);
					}}
					onDeleted={() => setDeletedName(deleting.name)}
				/>
			) : null}
			{archived.data?.truncated ? (
				<Text role="body" tone="secondary" className="m-0">
					{visibleArchived.length > 0 ? (
						<>Showing the first {visibleArchived.length} archived workspaces.</>
					) : (
						"Archive results are limited to the loaded page. Refresh to check for more."
					)}
				</Text>
			) : null}
		</div>
	);
}

function LastOpened({
	value,
	title,
	className,
}: {
	value: string;
	/** The full date and time, shown on hover. */
	title?: string;
	className?: string;
}) {
	return (
		<Text
			as="span"
			role="label"
			tone="secondary"
			title={title}
			className={cn("flex shrink-0 items-center gap-1 tabular-nums", className)}
		>
			<Clock size={12} aria-hidden="true" />
			{value}
		</Text>
	);
}

/** A private workspace is visible only to the member who owns it. */
function PrivateWorkspaceBadge() {
	return (
		<Text
			as="span"
			role="label"
			tone="secondary"
			className="flex shrink-0 items-center gap-1"
			title="Private: only you and your own tedis and agents can see this workspace"
		>
			<Lock size={11} aria-hidden="true" />
			Only you
		</Text>
	);
}

function WorkspaceIdentity({
	workspace,
	description,
	meta,
}: {
	workspace: Pick<OsWorkspace, "id" | "name" | "visibility" | "iconUrl">;
	description?: string | null;
	/** A quiet line under the description, such as the last-opened date. */
	meta?: ReactNode;
}) {
	return (
		<>
			<EntityAvatar
				id={workspace.id}
				name={workspace.name}
				role={workspace.visibility === "private" ? "private" : undefined}
				image={workspace.iconUrl}
				imageFit="contain"
				kind="workspace"
				className="size-9"
			/>
			<span className="grid min-w-0 flex-1 gap-0.5">
				<span className="flex min-w-0 flex-wrap items-center gap-2">
					<Text
						as="strong"
						role="body"
						weight="medium"
						tone="strong"
						className="min-w-0 break-words [overflow-wrap:anywhere]"
					>
						{workspace.name}
					</Text>
					<WorkspaceMutedIcon workspaceId={workspace.id} />
					<WorkspaceUnreadBadge
						workspaceId={workspace.id}
						name={workspace.name}
					/>
					{workspace.visibility === "private" ? (
						<PrivateWorkspaceBadge />
					) : null}
				</span>
				{description ? (
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="line-clamp-2 break-words [overflow-wrap:anywhere]"
					>
						{description}
					</Text>
				) : null}
				{meta}
			</span>
		</>
	);
}
