import { germanCopy } from "@/shared/os-copy-de";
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
import { getOsSurface } from "@/lib/os-surfaces";
import { useOsLocale } from "@/lib/use-os-locale";
import { ArchivedApps } from "./archived-apps";
import { ListNoMatches, ListEmpty, ListState } from "./list-state";
import { SharedWorkspacesList } from "./shared-workspaces-list";
import { useWorkspaceLibrary } from "./use-workspace-library";
import { ArchivedWorkspaces } from "./workspace-library-archive";
import { WorkspaceLibraryTable } from "./workspace-library-table";
import { WorkspaceTemplateStarters } from "./workspace-template-starters";

type LibraryView = "active" | "archived";

const LIBRARY_VIEWS = [
	{
		value: "active",
		get label() {
			return germanCopy("Active", "Aktiv");
		},
	},
	{
		value: "archived",
		get label() {
			return germanCopy("Archived", "Archiviert");
		},
	},
] as const;

export function WorkspaceLibraryPage({
	view,
	onViewChange,
}: {
	view: LibraryView;
	onViewChange: (view: LibraryView) => void;
}) {
	useOsLocale();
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
			title={surface.label}
			description={surface.description}
			actions={
				<CanvasWorkspaceControls
					onArchived={() => undefined}
					onSelected={openWorkspace}
				/>
			}
		>
			<ListLayout
				toolbarProps={{
					"aria-label": germanCopy(
						"Workspace controls",
						"Steuerung der Arbeitsbereichsübersicht",
					),
					className: "lg:items-center",
				}}
				filters={
					<SegmentedControl
						ariaLabel={germanCopy(
							"Workspace status",
							"Status des Arbeitsbereichs",
						)}
						className="shrink-0"
						onValueChange={(next) => {
							changeSearch("");
							onViewChange(next);
						}}
						options={LIBRARY_VIEWS}
						value={view}
					/>
				}
				toolbar={
					view === "active" &&
					workspaces.data &&
					(workspaces.data.items.length > 0 || normalizedSearch) ? (
						<SearchInput
							aria-label={germanCopy(
								"Search workspaces",
								"Arbeitsbereiche durchsuchen",
							)}
							containerClassName="w-full lg:ms-auto lg:w-80"
							onChange={(event) => changeSearch(event.target.value)}
							placeholder={germanCopy(
								"Search workspaces…",
								"Arbeitsbereiche durchsuchen …",
							)}
							value={search}
						/>
					) : null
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
											? germanCopy(
													"Favorite saved; favorites could not refresh",
													"Favorit gespeichert, aber die Favoritenliste konnte nicht aktualisiert werden",
												)
											: germanCopy(
													"Favorites are unavailable",
													"Favoriten sind nicht verfügbar",
												)}
									</>
								}
								error={preferences.error}
								onRetry={() => void retryFavorites()}
								retrying={preferences.isFetching}
								help={germanCopy(
									"Favorite state is unverified. You can still open workspaces.",
									"Der Favoritenstatus ist unbekannt. Du kannst Arbeitsbereiche trotzdem öffnen.",
								)}
							/>
						) : null}
						{favorite.isError ? (
							<Alert variant="destructive">
								<AlertTitle>
									{germanCopy(
										"Could not save favorite",
										"Favorit konnte nicht gespeichert werden",
									)}
								</AlertTitle>
								<AlertDescription className="break-words">
									{errorMessage(
										favorite.error,
										germanCopy(
											"The favorite could not be saved. Try again.",
											"Der Favorit konnte nicht gespeichert werden. Versuche es erneut.",
										),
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
											? germanCopy(
													"No workspaces in this loaded page",
													"Keine Arbeitsbereiche auf dieser Seite",
												)
											: germanCopy(
													"No workspaces yet",
													"Noch keine Arbeitsbereiche",
												)
									}
									description={
										workspaces.data?.truncated
											? germanCopy(
													"More workspaces may exist beyond this page.",
													"Auf weiteren Seiten können Arbeitsbereiche vorhanden sein.",
												)
											: germanCopy(
													"Create a workspace, or start from one of the templates below.",
													"Erstelle einen Arbeitsbereich oder verwende eine der Vorlagen unten.",
												)
									}
									action={
										<Button
											onClick={() =>
												void navigate({
													to: "/blueprints",
													search: { view: "explore" },
												})
											}
											size="sm"
											variant="outline"
										>
											{germanCopy("Browse templates", "Vorlagen durchsuchen")}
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
										<ListNoMatches
											title={germanCopy(
												"No matching workspaces",
												"Keine passenden Arbeitsbereiche",
											)}
											description={germanCopy(
												"Try another workspace name.",
												"Versuche es mit einem anderen Namen.",
											)}
											clearLabel={germanCopy(
												"Clear search",
												"Suche zurücksetzen",
											)}
											onClear={() => changeSearch("")}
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
