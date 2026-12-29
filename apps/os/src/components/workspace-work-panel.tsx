import { LinkSimple, Plus } from "@phosphor-icons/react";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useQueries } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { WorkspacePaneSkeleton } from "@/components/workspace-pane";
import {
	projectActiveAttemptsQueryOptions,
	workCaseListQueryOptions,
} from "@/lib/query-options/work";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useOsFormattingPreferences } from "@/lib/format";
import { dayKey } from "@/lib/time";
import { useNow } from "@/lib/use-now";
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
import { WorkspaceWorkBulkDialog } from "./workspace-work-bulk-dialog";
import { ScheduleDialog } from "./workspace-work-schedule-dialog";
import { WorkspaceWorkTimeline } from "./workspace-work-timeline-view";
import { DAY, TIMELINE_HISTORY_DAYS, utcDay } from "./workspace-work-timeline";
import { WorkspaceWorkToolbar, type WorkView } from "./workspace-work-toolbar";

const NewTaskDialog = lazy(() =>
	import("./new-task-dialog").then((module) => ({
		default: module.NewTaskDialog,
	})),
);

/**
 * Work for the projects linked to a Workspace. When the Workspace address
 * carries the view and project, the panel follows it and writes changes
 * back, so a Timeline or one project's Work can be linked.
 */
export function WorkspaceWorkPanel({
	workspaceId,
	view: addressView,
	projectId: addressProjectId,
	onAddressChange,
}: {
	workspaceId: string;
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
	const view = onAddressChange ? (addressView ?? "list") : localView;
	const projectId = onAddressChange
		? (addressProjectId ?? "all")
		: localProjectId;
	const setView = (next: WorkView) => {
		setLocalView(next);
		onAddressChange?.({
			workView: next === "list" ? undefined : next,
			workProject: addressProjectId,
		});
	};
	const setProjectId = (next: string) => {
		setLocalProjectId(next);
		onAddressChange?.({
			workView: addressView,
			workProject: next === "all" ? undefined : next,
		});
	};
	const [search, setSearch] = useState("");
	const [status, setStatus] = useState("all");
	const [overdue, setOverdue] = useState(false);
	useOsFormattingPreferences();
	const now = useNow(overdue, 60_000);
	const [hideEmpty, setHideEmpty] = useState(true);
	const [scheduledItem, setScheduledItem] = useState<WorkItem | null>(null);
	const effectiveProjectId = linked.some((link) => link.projectId === projectId)
		? projectId
		: "all";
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
	} = useWorkspaceWorkItems(visibleIds, {
		since: timelineCutoff,
		epicId,
		status,
		search,
	});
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
	const { work, epics, effectiveEpicId, hasFilters } = filterWorkspaceWork(
		allItems,
		attempts,
		epicQueries.flatMap((query) => query.data?.data ?? []),
		{
			projectId: effectiveProjectId,
			epicId,
			status,
			search,
			overdueBefore: overdue ? dayKey(new Date(now).toISOString()) : undefined,
		},
	);
	const selectionScope = JSON.stringify([
		workspaceId,
		effectiveProjectId,
		effectiveEpicId,
		status,
		search,
		overdue,
		view === "timeline",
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
				epic.targetResolutionAt &&
				epic.stage !== "closed" &&
				(effectiveEpicId === "all" || epic.id === effectiveEpicId),
		);

	return (
		<section
			aria-label="Workspace Work"
			className="min-h-0 min-w-0 flex-1 overflow-auto"
		>
			<WorkspaceWorkToolbar
				linked={linked}
				projectName={projectName}
				effectiveProjectId={effectiveProjectId}
				setProjectId={setProjectId}
				epics={epics}
				effectiveEpicId={effectiveEpicId}
				setEpicId={setEpicId}
				view={view}
				setView={setView}
				search={search}
				setSearch={setSearch}
				status={status}
				setStatus={setStatus}
				overdue={overdue}
				setOverdue={setOverdue}
				boardGrouping={boardGrouping}
				setBoardGrouping={setBoardGrouping}
				hideEmpty={hideEmpty}
				setHideEmpty={setHideEmpty}
				openNewTask={() => setCreatingTask(true)}
				openProjectManager={openProjectManager}
			/>
			<div className="grid gap-5 p-4 md:p-6">
				{view !== "timeline" && selected.length > 0 ? (
					<div className="flex flex-wrap items-center gap-2">
						<Text aria-live="polite">{selected.length} selected</Text>
						<Button
							size="sm"
							onClick={() =>
								setSelection((current) => ({ ...current, open: true }))
							}
						>
							Move or assign
						</Button>
						<Button
							size="sm"
							variant="ghost"
							onClick={() =>
								setSelection((current) => ({ ...current, ids: new Set() }))
							}
						>
							Clear selection
						</Button>
					</div>
				) : null}
				{hasFailedAttempts ||
				attemptQueries.some((query) => query.data?.hasMore) ? (
					<div className="flex flex-wrap items-baseline gap-x-2">
						<Text role="caption" tone="secondary">
							Some live progress is unavailable; work without a current run
							shows its accepted status.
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
								Try again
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
						title="Some workspace work could not be loaded"
					/>
				) : null}
				{links.isError ? null : links.isPending ||
				  reads.loadingOpen ||
				  (!overdue && !work.length && reads.loadingFinished) ? (
					<WorkspacePaneSkeleton label="Loading work" />
				) : !linked.length ? (
					<Empty
						appearance="quiet"
						title="No tasks here yet"
						description={
							canLinkProjects
								? "Add a task, or link a project to see its tasks here."
								: "Tasks appear here once an owner or admin links a project to this workspace."
						}
					>
						{canLinkProjects ? (
							<div className="flex flex-wrap justify-center gap-2">
								<Button size="sm" onClick={() => setCreatingTask(true)}>
									<Plus size={16} aria-hidden />
									New task
								</Button>
								<Button
									size="sm"
									variant="outline"
									onClick={openProjectManager}
								>
									<LinkSimple size={16} aria-hidden />
									Link a project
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
						attempts={attempts}
						epics={epics}
						effectiveEpicId={effectiveEpicId}
						boardGrouping={boardGrouping}
						hideEmpty={hideEmpty}
						hasMoreFinished={!overdue && reads.hasMoreFinished}
						showProjectNames={
							effectiveProjectId === "all" && visibleIds.length > 1
						}
						projectName={projectName}
						selectedIds={selection.ids}
						onToggleTask={toggleTask}
						setScheduledItem={setScheduledItem}
					/>
				)}
				{!overdue && !reads.loadingOpen && reads.hasMoreFinished ? (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<Text role="caption" tone="secondary">
							Only the newest finished work is shown.
						</Text>
						<Button
							size="sm"
							variant="outline"
							disabled={reads.loadingFinished}
							onClick={reads.showMoreFinished}
						>
							Show more finished work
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
			{selection.open ? (
				<WorkspaceWorkBulkDialog
					items={selected}
					projectName={projectName}
					onClose={(submitted) =>
						setSelection((current) => ({
							...current,
							open: false,
							ids: submitted ? new Set() : current.ids,
						}))
					}
				/>
			) : null}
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
