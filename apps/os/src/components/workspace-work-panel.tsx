import { germanCopy } from "@/shared/os-copy-de";
import { LinkSimple, Plus } from "@phosphor-icons/react";
import { COMPLETED_WORK_ARCHIVE_LIMIT } from "@tedix/api-contract/schemas/work-item-archive";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useQueries } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { SavedWorkViews } from "@/components/work-view-controls";
import { WorkspacePaneSkeleton } from "@/components/workspace-pane";
import {
	projectActiveAttemptsQueryOptions,
	workCaseListQueryOptions,
} from "@/lib/query-options/work";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useOsFormattingPreferences } from "@/lib/format";
import { dayKey } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useNow } from "@/lib/use-now";
import { WORK_PROGRESS } from "@/lib/workspace-work-progress";
import { useWorkspaceWorkItems } from "./use-workspace-work-items";
import {
	filterWorkspaceWork,
	WorkspaceWorkEmpty,
	WorkspaceWorkList,
} from "./workspace-work-list";
import {
	useWorkspaceWorkProjects,
	WorkspaceWorkProjectManager,
} from "./workspace-work-projects";
import { WorkspaceWorkArchiveDialog } from "./workspace-work-archive-dialog";
import { WorkspaceWorkBulkDialog } from "./workspace-work-bulk-dialog";
import { ScheduleDialog } from "./workspace-work-schedule-dialog";
import { WorkspaceWorkTimeline } from "./workspace-work-timeline-view";
import { DAY, TIMELINE_HISTORY_DAYS, utcDay } from "./workspace-work-timeline";
import {
	VIEWS,
	WORK_GROUP_OPTIONS,
	WORK_SORT_OPTIONS,
	WorkspaceWorkToolbar,
	type WorkView,
} from "./workspace-work-toolbar";

const NewTaskDialog = lazy(() =>
	import("./new-task-dialog").then((module) => ({
		default: module.NewTaskDialog,
	})),
);

/**
 * Direct tasks and linked projects in a workspace. When the workspace address
 * carries the view and project, the panel follows it and writes changes
 * back, so a Timeline or one project's Work can be linked.
 */
export function WorkspaceWorkPanel({
	workspaceId,
	workspaceName,
	view: addressView,
	projectId: addressProjectId,
	onAddressChange,
}: {
	workspaceId: string;
	workspaceName?: string;
	view?: WorkView;
	projectId?: string;
	onAddressChange?: (next: {
		workView: WorkView | undefined;
		workProject: string | undefined;
	}) => void;
}) {
	const projects = useWorkspaceWorkProjects(workspaceId);
	const { links, linked, projectName, setManage } = projects;
	// Linking a project to a workspace takes the same permission.
	const canLinkProjects = useCanManageTedis();
	const [creatingTask, setCreatingTask] = useState(false);
	const openProjectManager = () => setManage(true);
	const [localProjectId, setLocalProjectId] = useState("all");
	const [epicId, setEpicId] = useState("all");
	const [boardGrouping, setBoardGrouping] = useState("status");
	const [localView, setLocalView] = useState<WorkView>("list");
	const [archived, setArchived] = useState(false);
	const regularView = onAddressChange ? (addressView ?? "list") : localView;
	const view = archived ? "list" : regularView;
	const role = useOsOperationalContext().data?.authority?.role;
	const canArchive = role === "owner" || role === "admin";
	const projectId = onAddressChange
		? (addressProjectId ?? "all")
		: localProjectId;
	const setScope = (next: WorkView, nextProjectId: string) => {
		setLocalView(next);
		setLocalProjectId(nextProjectId);
		onAddressChange?.({
			workView: next === "list" ? undefined : next,
			workProject: nextProjectId === "all" ? undefined : nextProjectId,
		});
	};
	const setProjectId = (next: string) => setScope(regularView, next);
	const [search, setSearch] = useState("");
	const [regularStatus, setStatus] = useState("all");
	const [regularOverdue, setOverdue] = useState(false);
	const status = archived ? "completed" : regularStatus;
	const overdue = !archived && regularOverdue;
	useOsFormattingPreferences();
	const now = useNow(overdue, 60_000);
	const [sort, setSort] = useState("default");
	const [regularBlockedOnly, setBlockedOnly] = useState(false);
	const blockedOnly = !archived && regularBlockedOnly;
	const [hideEmpty, setHideEmpty] = useState(true);
	const [scheduledItem, setScheduledItem] = useState<WorkItem | null>(null);
	const effectiveProjectId = linked.some((link) => link.projectId === projectId)
		? projectId
		: "all";
	const restoreView = (saved: Record<string, string>) => {
		const project = saved.project ?? "all";
		if (
			project !== "all" &&
			!linked.some((link) => link.projectId === project)
		) {
			toast.warning(
				germanCopy(
					"This view’s project is no longer linked to the workspace.",
					"Das Projekt dieser Ansicht ist nicht mehr mit dem Arbeitsbereich verknüpft.",
				),
			);
			return;
		}
		setScope(
			VIEWS.find(({ value }) => value === saved.view)?.value ?? "list",
			project,
		);
		setEpicId(saved.epic ?? "all");
		setSearch(saved.q?.slice(0, 200) ?? "");
		setStatus(WORK_PROGRESS.find((value) => value === saved.status) ?? "all");
		setSort(
			WORK_SORT_OPTIONS.find(({ value }) => value === saved.sort)?.value ??
				"default",
		);
		setBoardGrouping(
			WORK_GROUP_OPTIONS.find(({ value }) => value === saved.grouping)?.value ??
				"status",
		);
		setBlockedOnly(saved.blocked === "true");
		setOverdue(saved.overdue === "true");
		setHideEmpty(saved.hideEmpty !== "false");
	};
	const visibleIds = linked
		.filter(
			(link) =>
				effectiveProjectId === "all" || link.projectId === effectiveProjectId,
		)
		.map((link) => link.projectId);
	const today = utcDay(now);
	const openOrFinishedSince = new Date(
		today - TIMELINE_HISTORY_DAYS * DAY,
	).toISOString();
	const timelineCutoff = view === "timeline" ? openOrFinishedSince : undefined;
	const {
		items: allItems,
		queries: itemQueries,
		...reads
	} = useWorkspaceWorkItems(
		visibleIds,
		{ since: timelineCutoff, epicId, status, search, archived },
		effectiveProjectId === "all" ? workspaceId : undefined,
	);
	const epicQueries = useQueries({
		queries: visibleIds.map((id) =>
			workCaseListQueryOptions({ projectId: id, limit: 50 }),
		),
	});
	const attemptQueries = useQueries({
		queries: visibleIds.map(projectActiveAttemptsQueryOptions),
	});
	// Retrying a failed query with no data makes it pending again.
	const failedAttemptQueries = attemptQueries.filter(
		(query) => query.isError || (query.isPending && query.isFetched),
	);
	const hasFailedAttempts = failedAttemptQueries.length > 0;
	const attempts = attemptQueries.flatMap(
		(query) => query.data?.data.map((entry) => entry.attempt) ?? [],
	);
	const directAttempts = allItems.flatMap((item) =>
		item.activeAttempt &&
		item.latestAttempt?.attemptId === item.activeAttempt.attemptId
			? [
					{
						workItemId: item.id,
						runtimeState: item.latestAttempt.runtimeState,
						expiresAt: item.activeAttempt.expiresAt,
						attemptNumber: 0,
					},
				]
			: [],
	);
	const workAttempts = [...attempts, ...directAttempts];
	const { work, epics, effectiveEpicId, hasFilters } = filterWorkspaceWork(
		allItems,
		workAttempts,
		epicQueries.flatMap((query) => query.data?.data ?? []),
		{
			projectId: effectiveProjectId,
			epicId,
			status,
			search,
			overdueBefore: overdue ? dayKey(new Date(now).toISOString()) : undefined,
			blockedOnly,
			sort,
		},
	);
	const selectionScope = JSON.stringify([
		workspaceId,
		effectiveProjectId,
		effectiveEpicId,
		status,
		search,
		overdue,
		blockedOnly,
		view === "timeline",
		archived,
	]);
	const [selection, setSelection] = useState({
		scope: selectionScope,
		ids: new Set<string>(),
		open: false,
	});
	if (selection.scope !== selectionScope) {
		setSelection({ scope: selectionScope, ids: new Set(), open: false });
	}
	const selected = work.filter((item) => selection.ids.has(item.id));
	const completedSelection =
		selected.length > 0 &&
		selected.every((item) => item.disposition === "completed");
	// Each opening is a new change; a closed one stays mounted to offer Undo.
	const [bulk, setBulk] = useState({ workspaceId, opened: 0 });
	const [archiveDialog, setArchiveDialog] = useState({
		open: false,
		items: [] as WorkItem[],
		restore: false,
	});
	const toggleTask = (id: string) =>
		setSelection((current) => {
			const ids = new Set(current.ids);
			if (!ids.delete(id)) ids.add(id);
			return { ...current, ids };
		});
	// An open epic with a target date is the dated checkpoint on the timeline.
	const datedEpics = epicQueries
		.flatMap((query) => query.data?.data ?? [])
		.filter(
			(epic) =>
				!overdue &&
				!blockedOnly &&
				epic.targetResolutionAt &&
				epic.stage !== "closed" &&
				(effectiveEpicId === "all" || epic.id === effectiveEpicId),
		);

	return (
		<section
			aria-label={germanCopy("Workspace Work", "Aufgaben im Arbeitsbereich")}
			className="min-h-0 min-w-0 flex-1 overflow-auto"
		>
			<WorkspaceWorkToolbar
				workspaceName={workspaceName}
				archived={archived}
				toggleArchive={() => setArchived(!archived)}
				linked={linked}
				hasTasks={allItems.length > 0}
				projectName={projectName}
				effectiveProjectId={effectiveProjectId}
				setProjectId={setProjectId}
				epics={epics}
				effectiveEpicId={effectiveEpicId}
				setEpicId={setEpicId}
				view={view}
				setView={(next) => setScope(next, projectId)}
				search={search}
				setSearch={setSearch}
				status={status}
				setStatus={setStatus}
				overdue={overdue}
				setOverdue={setOverdue}
				sort={sort}
				setSort={setSort}
				blockedOnly={blockedOnly}
				setBlockedOnly={setBlockedOnly}
				boardGrouping={boardGrouping}
				setBoardGrouping={setBoardGrouping}
				hideEmpty={hideEmpty}
				setHideEmpty={setHideEmpty}
				openNewTask={() => setCreatingTask(true)}
				openProjectManager={openProjectManager}
				savedViews={
					links.isSuccess &&
					linked.length > 0 && (
						<SavedWorkViews
							workspaceId={workspaceId}
							search={{
								view,
								project: effectiveProjectId,
								epic: epicId,
								q: search,
								status,
								sort,
								grouping: boardGrouping,
								blocked: String(blockedOnly),
								overdue: String(overdue),
								hideEmpty: String(hideEmpty),
							}}
							onRestore={restoreView}
						/>
					)
				}
			/>
			<div className="grid gap-5 p-4 md:p-6">
				{view !== "timeline" && selected.length > 0 ? (
					<div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-lg bg-kumo-base py-2">
						<Text aria-live="polite">{selected.length} selected</Text>
						{canArchive && completedSelection ? (
							<Button
								size="sm"
								disabled={selected.length > COMPLETED_WORK_ARCHIVE_LIMIT}
								onClick={() =>
									setArchiveDialog({
										open: true,
										items: selected,
										restore: archived,
									})
								}
							>
								{archived
									? germanCopy("Restore selected", "Auswahl wiederherstellen")
									: germanCopy("Archive selected", "Auswahl archivieren")}
							</Button>
						) : null}
						{!archived && !completedSelection ? (
							<Button
								size="sm"
								onClick={() => {
									setBulk(({ opened }) => ({
										workspaceId,
										opened: opened + 1,
									}));
									setSelection((current) => ({ ...current, open: true }));
								}}
							>
								{germanCopy("Change tasks", "Aufgaben ändern")}
							</Button>
						) : null}
						<Button
							size="sm"
							variant="ghost"
							onClick={() =>
								setSelection((current) => ({ ...current, ids: new Set() }))
							}
						>
							{germanCopy("Clear selection", "Auswahl aufheben")}
						</Button>
					</div>
				) : null}
				{bulk.opened && bulk.workspaceId === workspaceId ? (
					<WorkspaceWorkBulkDialog
						key={bulk.opened}
						open={selection.open}
						items={selected}
						projectName={projectName}
						onClose={(submitted) => {
							if (!submitted) setBulk({ workspaceId, opened: 0 });
							setSelection((current) => ({
								...current,
								open: false,
								ids: submitted ? new Set() : current.ids,
							}));
						}}
					/>
				) : null}
				{hasFailedAttempts ||
				attemptQueries.some((query) => query.data?.hasMore) ? (
					<div className="flex flex-wrap items-baseline gap-x-2">
						<Text role="caption" tone="secondary">
							{germanCopy(
								"Some live progress is unavailable; work without a current run shows its accepted status.",
								"Einige Fortschrittsdaten fehlen. Aufgaben ohne laufende Ausführung zeigen den Status „Angenommen“.",
							)}
						</Text>
						{hasFailedAttempts && (
							<Button
								size="xs"
								variant="link"
								disabled={failedAttemptQueries.some(
									(query) => query.fetchStatus !== "idle",
								)}
								onClick={() => {
									for (const query of failedAttemptQueries) {
										void query.refetch({ cancelRefetch: false });
									}
								}}
							>
								{germanCopy("Try again", "Erneut versuchen")}
							</Button>
						)}
					</div>
				) : null}
				{links.isError || itemQueries.some((query) => query.isError) ? (
					<LoadError
						error={
							links.error ?? itemQueries.find((query) => query.isError)?.error
						}
						onRetry={() => {
							void links.refetch();
							for (const query of itemQueries) void query.refetch();
						}}
						retrying={
							links.isFetching || itemQueries.some((query) => query.isFetching)
						}
						title={germanCopy(
							"Some workspace work could not be loaded",
							"Einige Aufgaben des Arbeitsbereichs konnten nicht geladen werden",
						)}
					/>
				) : null}
				{links.isError ? null : links.isPending ||
				  reads.loadingOpen ||
				  (!overdue && !work.length && reads.loadingFinished) ? (
					<WorkspacePaneSkeleton
						label={germanCopy("Loading work", "Aufgaben werden geladen")}
					/>
				) : archived && !work.length ? (
					<Empty
						appearance="quiet"
						title={germanCopy(
							"No archived tasks match",
							"Keine passenden archivierten Aufgaben",
						)}
					/>
				) : !linked.length && !allItems.length && !hasFilters ? (
					<Empty
						appearance="quiet"
						title={germanCopy(
							"No tasks here yet",
							"Hier gibt es noch keine Aufgaben",
						)}
						description={
							canLinkProjects
								? germanCopy(
										"Add a task, or link a project to see its tasks here.",
										"Füge eine Aufgabe hinzu oder verknüpfe ein Projekt, um seine Aufgaben hier zu sehen.",
									)
								: undefined
						}
					>
						{canLinkProjects ? (
							<div className="flex flex-wrap justify-center gap-2">
								<Button size="sm" onClick={() => setCreatingTask(true)}>
									<Plus size={16} aria-hidden />
									{germanCopy("New task", "Neue Aufgabe")}
								</Button>
								<Button
									size="sm"
									variant="outline"
									onClick={openProjectManager}
								>
									<LinkSimple size={16} aria-hidden />
									{germanCopy("Link a project", "Projekt verknüpfen")}
								</Button>
							</div>
						) : null}
					</Empty>
				) : !work.length && (view !== "timeline" || !datedEpics.length) ? (
					<WorkspaceWorkEmpty
						view={view}
						hasFilters={hasFilters}
						onClearFilters={() => {
							setProjectId("all");
							setEpicId("all");
							setStatus("all");
							setSearch("");
							setOverdue(false);
							setBlockedOnly(false);
						}}
					/>
				) : view === "timeline" ? (
					<WorkspaceWorkTimeline
						work={work}
						today={today}
						datedEpics={datedEpics}
						setScheduledItem={setScheduledItem}
					/>
				) : (
					<WorkspaceWorkList
						view={view}
						work={work}
						attempts={workAttempts}
						epics={epics}
						effectiveEpicId={effectiveEpicId}
						boardGrouping={boardGrouping}
						sort={sort}
						hideEmpty={hideEmpty}
						hasMoreFinished={!overdue && !blockedOnly && reads.hasMoreFinished}
						showProjectNames={effectiveProjectId === "all"}
						projectName={projectName}
						selectedIds={selection.ids}
						onToggleTask={toggleTask}
						setScheduledItem={setScheduledItem}
					/>
				)}
				{!overdue &&
				!blockedOnly &&
				!reads.loadingOpen &&
				reads.hasMoreFinished ? (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<Text role="caption" tone="secondary">
							{germanCopy(
								"Only the newest finished work is shown.",
								"Nur die zuletzt abgeschlossenen Aufgaben werden angezeigt.",
							)}
						</Text>
						<Button
							size="sm"
							variant="outline"
							disabled={reads.loadingFinished}
							onClick={reads.showMoreFinished}
						>
							{archived
								? germanCopy(
										"Show more archived tasks",
										"Weitere archivierte Aufgaben anzeigen",
									)
								: germanCopy(
										"Show more finished work",
										"Weitere abgeschlossene Aufgaben anzeigen",
									)}
						</Button>
					</div>
				) : null}
			</div>
			<WorkspaceWorkProjectManager
				workspaceId={workspaceId}
				projects={projects}
				projectWorkTotal={reads.projectTotal}
			/>
			{creatingTask ? (
				<Suspense fallback={null}>
					<NewTaskDialog
						projectId={
							effectiveProjectId === "all" ? undefined : effectiveProjectId
						}
						workspace={{
							id: workspaceId,
							projects: linked.map((link) => ({
								id: link.projectId,
								name: projectName(link.projectId),
							})),
						}}
						onClose={() => setCreatingTask(false)}
					/>
				</Suspense>
			) : null}
			<WorkspaceWorkArchiveDialog
				{...archiveDialog}
				projectName={projectName}
				onClose={(changed) => {
					setArchiveDialog((current) => ({ ...current, open: false }));
					if (changed)
						setSelection((current) => ({ ...current, ids: new Set() }));
				}}
			/>
			{scheduledItem ? (
				<ScheduleDialog
					key={scheduledItem.id}
					item={scheduledItem}
					close={() => setScheduledItem(null)}
				/>
			) : null}
		</section>
	);
}
