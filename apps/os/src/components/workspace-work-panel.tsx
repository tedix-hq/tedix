import { LinkSimple } from "@phosphor-icons/react";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useQueries } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { WorkspacePaneSkeleton } from "@/components/workspace-pane";
import {
	projectActiveAttemptsQueryOptions,
	workCaseListQueryOptions,
	WORKSPACE_WORK_PAGE_SIZE,
	workspaceWorkItemsQueryOptions,
} from "@/lib/query-options/work";
import { workProgress } from "@/lib/workspace-work-progress";
import { WorkspaceWorkList } from "./workspace-work-list";
import {
	useWorkspaceWorkProjects,
	WorkspaceWorkProjectManager,
} from "./workspace-work-projects";
import { ScheduleDialog } from "./workspace-work-schedule-dialog";
import { WorkspaceWorkTimeline } from "./workspace-work-timeline-view";
import { DAY, TIMELINE_HISTORY_DAYS, utcDay } from "./workspace-work-timeline";
import { WorkspaceWorkToolbar, type WorkView } from "./workspace-work-toolbar";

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
	const today = utcDay(Date.now());
	const openOrFinishedSince = new Date(
		today - TIMELINE_HISTORY_DAYS * DAY,
	).toISOString();
	const timelineCutoff = view === "timeline" ? openOrFinishedSince : undefined;
	const firstPages = useQueries({
		queries: visibleIds.map((id) =>
			workspaceWorkItemsQueryOptions(id, 0, timelineCutoff),
		),
	});
	const laterPages = useQueries({
		queries: visibleIds.flatMap((id, index) => {
			const total = firstPages[index]?.data?.pagination.total ?? 0;
			return Array.from(
				{
					length: Math.max(0, Math.ceil(total / WORKSPACE_WORK_PAGE_SIZE) - 1),
				},
				(_, page) =>
					workspaceWorkItemsQueryOptions(
						id,
						(page + 1) * WORKSPACE_WORK_PAGE_SIZE,
						timelineCutoff,
					),
			);
		}),
	});
	const itemQueries = [...firstPages, ...laterPages];
	const allItems = [
		...new Map(
			itemQueries
				.flatMap((query) => query.data?.data ?? [])
				.map((item) => [item.id, item]),
		).values(),
	];
	const epics = [
		...new Map(
			allItems
				.flatMap((item) => item.epics ?? [])
				.map((epic) => [epic.id, epic]),
		).values(),
	].sort((a, b) => a.title.localeCompare(b.title));
	const effectiveEpicId = epics.some((epic) => epic.id === epicId)
		? epicId
		: "all";
	const hasFilters =
		effectiveProjectId !== "all" ||
		effectiveEpicId !== "all" ||
		status !== "all" ||
		search.trim() !== "";
	const epicQueries = useQueries({
		queries: visibleIds.map((id) =>
			workCaseListQueryOptions({ projectId: id, limit: 50 }),
		),
	});
	// An open epic with a target date is the dated checkpoint on the timeline.
	const datedEpics = epicQueries
		.flatMap((query) => query.data?.data ?? [])
		.filter(
			(epic) =>
				epic.targetResolutionAt &&
				epic.stage !== "closed" &&
				(effectiveEpicId === "all" || epic.id === effectiveEpicId),
		);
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
	const searchTerm = search.trim().toLocaleLowerCase();
	const work = allItems.filter(
		(item) =>
			(effectiveEpicId === "all" ||
				item.epics?.some((epic) => epic.id === effectiveEpicId)) &&
			(status === "all" || workProgress(item, attempts) === status) &&
			item.title.toLocaleLowerCase().includes(searchTerm),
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
				boardGrouping={boardGrouping}
				setBoardGrouping={setBoardGrouping}
				hideEmpty={hideEmpty}
				setHideEmpty={setHideEmpty}
				openProjectManager={openProjectManager}
			/>
			<div className="grid gap-5 p-4 md:p-6">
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
								Retry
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
				  itemQueries.some((query) => query.isPending) ? (
					<WorkspacePaneSkeleton label="Loading work" />
				) : !linked.length ? (
					<Empty
						appearance="quiet"
						title="No linked projects"
						description="Bring your project work into this workspace."
					>
						<Button size="sm" onClick={openProjectManager}>
							<LinkSimple size={16} aria-hidden />
							Link a project
						</Button>
					</Empty>
				) : !work.length && (view !== "timeline" || !datedEpics.length) ? (
					<Empty
						appearance="quiet"
						title={
							hasFilters
								? "No work matches these filters."
								: view === "timeline"
									? `No open work or work finished in the last ${TIMELINE_HISTORY_DAYS} days.`
									: "No work in the linked projects yet."
						}
					>
						{hasFilters && (
							<Button
								size="sm"
								variant="outline"
								onClick={() => {
									setProjectId("all");
									setEpicId("all");
									setStatus("all");
									setSearch("");
								}}
							>
								Clear filters
							</Button>
						)}
					</Empty>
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
						showProjectNames={
							effectiveProjectId === "all" && visibleIds.length > 1
						}
						projectName={projectName}
						setScheduledItem={setScheduledItem}
					/>
				)}
			</div>
			<WorkspaceWorkProjectManager
				workspaceId={workspaceId}
				projects={projects}
				projectWorkTotal={(id) =>
					view !== "timeline"
						? firstPages[visibleIds.indexOf(id)]?.data?.pagination.total
						: undefined
				}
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
