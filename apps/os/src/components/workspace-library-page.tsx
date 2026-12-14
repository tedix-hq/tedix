import { errorMessage } from "../lib/orpc-error";
import { WorkspaceMutedIcon } from "@/components/workspace-muted-icon";
import { WorkspaceUnreadBadge } from "@/components/workspace-unread-badge";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { WorkspaceListRow } from "./workspace-list-row";
import { EntityAvatar } from "@/shared/entity-avatar";
import {
	Archive,
	Clock,
	Lock,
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
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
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
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { absoluteTime, formatDateTime } from "@/lib/time";
import { useSetWorkspaceFavorite } from "@/lib/workspace-favorite";
import {
	formatWorkspaceLastUsed,
	groupWorkspaceLibrary,
	workspaceDescriptionForDisplay,
	workspaceLastUsedAt,
	type WorkspaceLibraryEntry,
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
	view,
	onViewChange,
}: {
	view: LibraryView;
	onViewChange: (view: LibraryView) => void;
}) {
	const navigate = useNavigate();
	const surface = getOsSurface("workspaces");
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

	const workspaceMenu = ({ workspace, preference }: WorkspaceLibraryEntry) => ({
		workspace,
		pin: {
			pinned: preference?.favorite ?? false,
			disabled: !favoritesKnown || favorite.isPending,
			onToggle: () => {
				if (!favoritesKnown || favoriteInFlight.current) return;
				favoriteInFlight.current = true;
				favorite.mutate({
					workspaceId: workspace.id,
					favorite: !(preference?.favorite ?? false),
				});
			},
		},
	});
	const columns: TableColumn<WorkspaceLibraryEntry>[] = [
		{
			header: "Workspace",
			accessor: (entry) => (
				<WorkspaceLibraryLink
					entry={entry}
					pinned={favoritesKnown && !!entry.preference?.favorite}
				/>
			),
		},
		{
			header: "Access",
			accessor: ({ workspace }) => <WorkspaceAccess workspace={workspace} />,
			cellClassName: "w-32",
		},
		{
			header: "Last activity",
			accessor: (entry) => <WorkspaceLastActivity entry={entry} />,
			cellClassName: "w-40",
		},
		{
			// This menu owns the workspace dialogs, which stay mounted after it closes.
			header: <span className="sr-only">Actions</span>,
			cellClassName: "w-12",
			accessor: (entry) => <WorkspaceRowMenu {...workspaceMenu(entry)} />,
		},
	];

	return (
		<PageShell
			width="bleed"
			title={surface.label}
			description={surface.description}
		>
			<ListLayout
				toolbarProps={{
					"aria-label": "Workspace controls",
					className: "lg:items-center",
				}}
				filters={
					<SegmentedControl
						ariaLabel="Workspace status"
						className="shrink-0"
						compact
						onValueChange={(next) => {
							changeSearch("");
							onViewChange(next);
						}}
						options={LIBRARY_VIEWS}
						value={view}
					/>
				}
				toolbar={
					<div className="flex min-w-0 flex-wrap items-center gap-2 lg:ms-auto">
						{view === "active" &&
						workspaces.data &&
						(workspaces.data.items.length > 0 || normalizedSearch) ? (
							<SearchInput
								aria-label="Search workspaces"
								containerClassName="w-full sm:w-80"
								onChange={(event) => changeSearch(event.target.value)}
								placeholder="Search workspaces…"
								value={search}
							/>
						) : null}
						<CanvasWorkspaceControls
							onArchived={() => undefined}
							onSelected={(workspaceId) =>
								void navigate({
									to: "/workspace/$workspaceId",
									params: { workspaceId },
								})
							}
						/>
					</div>
				}
			>
				{view === "active" ? <SharedWorkspacesList /> : null}
				{view === "archived" ? (
					<>
						<ArchivedWorkspaces
							restoredAt={restoredAt}
							onRestored={(id, updatedAt) =>
								setRestoredAt((previous) =>
									new Map(previous).set(id, updatedAt),
								)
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
											<DataTable
												data={displayedWorkspaces}
												columns={columns}
												rowKey={({ workspace }) => workspace.id}
												scrollLabel="Workspaces"
												collectionItem={(entry) => (
													<WorkspaceRowMenu
														{...workspaceMenu(entry)}
														render={<WorkspaceListRow />}
													>
														<WorkspaceLibraryLink
															entry={entry}
															pinned={
																favoritesKnown && !!entry.preference?.favorite
															}
															meta={<WorkspaceLastActivity entry={entry} />}
														/>
													</WorkspaceRowMenu>
												)}
											/>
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
											action={
												<Button
													variant="outline"
													size="sm"
													onClick={() => changeSearch("")}
												>
													Clear search
												</Button>
											}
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
			</ListLayout>
		</PageShell>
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
	if (archived.isPending)
		return (
			<div
				role="status"
				aria-busy="true"
				aria-label="Loading archived workspaces"
			>
				<ListSkeleton rows={4} />
			</div>
		);

	const archiveActions = (workspace: OsWorkspace) => (
		<>
			<DropdownMenuItem
				disabled={restore.isPending || restoreRefreshFailed || archived.isError}
				onClick={() => {
					if (restoreInFlight.current) return;
					restoreInFlight.current = true;
					restore.mutate({ workspaceId: workspace.id });
				}}
			>
				{restore.isPending && restore.variables?.workspaceId === workspace.id
					? "Restoring…"
					: "Restore"}
			</DropdownMenuItem>
			<DropdownMenuItem
				variant="danger"
				disabled={
					(restore.isPending &&
						restore.variables?.workspaceId === workspace.id) ||
					archived.isError
				}
				onClick={() => setDeleting(workspace)}
			>
				<Trash size={14} aria-hidden="true" />
				Delete permanently
			</DropdownMenuItem>
		</>
	);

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
				<ListEmpty
					icon={<Archive size={20} />}
					title={
						archived.data.truncated
							? "No archived workspaces in this loaded page"
							: "No archived workspaces"
					}
					description={
						archived.data.truncated
							? "More archived workspaces may exist beyond this page."
							: "To archive a workspace, open its actions menu in Active and choose Archive."
					}
				/>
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
				<DataTable
					data={visibleArchived}
					columns={[
						{
							header: "Workspace",
							accessor: (workspace) => (
								<div className="flex min-w-0 items-center gap-3">
									<WorkspaceIdentity workspace={workspace} />
								</div>
							),
						},
						{
							header: "Access",
							accessor: (workspace) => (
								<WorkspaceAccess workspace={workspace} />
							),
							cellClassName: "w-32",
						},
						{
							header: "Archived on",
							accessor: archivedDate,
							cellClassName: "w-40",
						},
					]}
					rowKey="id"
					scrollLabel="Archived workspaces"
					rowActions={archiveActions}
					rowActionsLabel={workspaceActionsLabel}
					collectionItem={(workspace) => (
						<WorkspaceListRow>
							<WorkspaceIdentity
								workspace={workspace}
								description={`Archived ${archivedDate(workspace)}`}
							/>
							<RowActionsMenu label={workspaceActionsLabel(workspace)}>
								{archiveActions(workspace)}
							</RowActionsMenu>
						</WorkspaceListRow>
					)}
				/>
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

function archivedDate(workspace: OsWorkspace) {
	return formatDateTime(new Date(workspace.updatedAt), { dateStyle: "medium" });
}

function workspaceActionsLabel(workspace: OsWorkspace) {
	return `Actions for ${workspace.name}`;
}

function WorkspaceLibraryLink({
	entry,
	pinned,
	meta,
}: {
	entry: WorkspaceLibraryEntry;
	pinned: boolean;
	meta?: ReactNode;
}) {
	const { workspace } = entry;
	return (
		<Link
			className="flex min-w-0 flex-1 items-center gap-3"
			href={`/workspace/${workspace.id}`}
			variant="collection"
		>
			<WorkspaceIdentity
				workspace={workspace}
				description={workspaceDescriptionForDisplay(workspace.description)}
				pinned={pinned}
				meta={meta}
			/>
		</Link>
	);
}

function WorkspaceLastActivity({ entry }: { entry: WorkspaceLibraryEntry }) {
	const lastUsedAt = workspaceLastUsedAt(entry);
	if (!lastUsedAt) return null;
	return (
		<Text
			as="span"
			role="label"
			tone="secondary"
			title={`${entry.preference?.lastOpenedAt ? "Last opened" : "Last changed"} ${absoluteTime(lastUsedAt)}`}
			className="flex items-center gap-1 tabular-nums"
		>
			<Clock size={12} aria-hidden="true" />
			{formatWorkspaceLastUsed(lastUsedAt)}
		</Text>
	);
}

function WorkspaceAccess({ workspace }: { workspace: OsWorkspace }) {
	return workspace.visibility === "private" ? (
		<PrivateWorkspaceBadge />
	) : (
		"Organization"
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
	pinned = false,
}: {
	workspace: Pick<OsWorkspace, "id" | "name" | "visibility" | "iconUrl">;
	description?: string | null;
	pinned?: boolean;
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
					{pinned ? (
						<Star
							size={14}
							weight="fill"
							className="shrink-0 text-kumo-link"
							aria-label="Pinned"
						/>
					) : null}
					<WorkspaceMutedIcon workspaceId={workspace.id} />
					<WorkspaceUnreadBadge
						workspaceId={workspace.id}
						name={workspace.name}
					/>
					{workspace.visibility === "private" ? (
						<span className="md:hidden">
							<PrivateWorkspaceBadge />
						</span>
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
