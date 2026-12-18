import { SquaresFour } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { CanvasWorkspaceControls } from "@/components/canvas-workspace-controls";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import { getOsSurface } from "@/lib/os-navigation";
import { ArchivedApps } from "./archived-apps";
import { ListEmpty, ListState } from "./list-state";
import { SharedWorkspacesList } from "./shared-workspaces-list";
import { useWorkspaceLibrary } from "./use-workspace-library";
import { ArchivedWorkspaces } from "./workspace-library-archive";
import { WorkspaceLibraryTable } from "./workspace-library-table";
import { WorkspaceTemplateStarters } from "./workspace-template-starters";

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
	const [restoredAt, setRestoredAt] = useState<ReadonlyMap<string, string>>(
		new Map(),
	);
	const {
		search,
		normalizedSearch,
		searchSettled,
		changeSearch,
		workspaces,
		preferences,
		favorite,
		favoriteRefreshFailed,
		favoritesKnown,
		retryFavorites,
		getWorkspacePin,
		displayedWorkspaces,
		workspaceCount,
		showWorkspaceCount,
		showMore,
	} = useWorkspaceLibrary();
	const openWorkspace = (workspaceId: string) =>
		void navigate({
			to: "/workspace/$workspaceId",
			params: { workspaceId },
		});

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
							onSelected={openWorkspace}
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
									<WorkspaceTemplateStarters onCreated={openWorkspace} />
								)}
							</>
						}
					>
						{() =>
							workspaces.data ? (
								<div className="grid gap-4">
									{workspaceCount > 0 ? (
										<WorkspaceLibraryTable
											entries={displayedWorkspaces}
											workspaceCount={workspaceCount}
											showWorkspaceCount={showWorkspaceCount}
											onShowMore={showMore}
											favoritesKnown={favoritesKnown}
											getWorkspacePin={getWorkspacePin}
										/>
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
