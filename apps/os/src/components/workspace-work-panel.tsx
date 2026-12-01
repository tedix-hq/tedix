import { LinkSimple } from "@phosphor-icons/react";
import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { type CSSProperties, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { ConfirmDialog } from "./confirm-dialog";
import { Empty } from "@/components/kumo/empty";
import { WorkspaceListRow } from "./workspace-list-row";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogDescription,
} from "@/components/kumo/dialog";
import { Label } from "@/components/kumo/label";
import { Collection, SectionTitle } from "@/components/kumo/page";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import {
	WorkspacePaneHeader,
	WorkspacePaneSkeleton,
} from "@/components/workspace-pane";
import { osApi } from "@/lib/api";
import {
	projectListQueryOptions,
	projectActiveAttemptsQueryOptions,
	workCaseListQueryOptions,
	WORKSPACE_WORK_PAGE_SIZE,
	workspaceWorkItemsQueryOptions,
	workspaceWorkProjectsQueryOptions,
	osQuery,
} from "@/lib/os-query-options";

import { WORK_PROGRESS, workProgress } from "@/lib/workspace-work-progress";

const VIEWS = [
	{ value: "list", label: "List" },
	{ value: "board", label: "Board" },
	{ value: "timeline", label: "Timeline" },
] as const;
type WorkView = (typeof VIEWS)[number]["value"];
const STATUSES = WORK_PROGRESS;
const canSchedule = (item: WorkItem) =>
	item.disposition === "proposed" || item.disposition === "accepted";
const DAY = 86_400_000;
const label = (value: string) =>
	value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
const dateLabel = (value: string | number) =>
	new Date(value).toLocaleDateString(undefined, {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});

function Picker({
	value,
	onChange,
	name,
	options,
}: {
	value: string;
	onChange: (value: string) => void;
	name: string;
	options: { value: string; label: string }[];
}) {
	return (
		<Select
			value={value}
			onValueChange={(next) => {
				if (next !== null) onChange(next);
			}}
		>
			<SelectTrigger
				aria-label={name}
				size="sm"
				className="w-auto min-w-32 max-w-64"
			>
				<SelectValue>
					{options.find((option) => option.value === value)?.label}
				</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{options.map((option) => (
					<SelectItem key={option.value} value={option.value}>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

function ItemLink({ item }: { item: WorkItem }) {
	return (
		<Link
			href={`/work/items/${item.id}`}
			variant="record"
			className="min-w-0 font-medium [overflow-wrap:anywhere]"
		>
			{item.title}
		</Link>
	);
}

function ScheduleDialog({
	item,
	close,
}: {
	item: WorkItem;
	close: () => void;
}) {
	const queryClient = useQueryClient();
	const [start, setStart] = useState(item.startAt?.slice(0, 10) ?? "");
	const [duration, setDuration] = useState(
		item.durationDays?.toString() ?? "1",
	);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQuery.workItems.key() });
	const save = useMutation({
		mutationFn: () =>
			osApi.workItems.updateSpecification({
				id: item.id,
				expectedWorkItemVersion: item.version,
				startAt: start ? `${start}T00:00:00.000Z` : null,
				durationDays: duration ? Number(duration) : null,
			}),
		onSuccess: async () => {
			await refresh();
			close();
		},
		onError: refresh,
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>Schedule work</DialogTitle>
					<DialogDescription>{item.title}</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						save.mutate();
					}}
				>
					<div className="grid gap-1">
						<Label htmlFor="work-start-date">Start date</Label>
						<Input
							id="work-start-date"
							type="date"
							value={start}
							onChange={(event) => setStart(event.target.value)}
						/>
					</div>
					<div className="grid gap-1">
						<Label htmlFor="work-duration-days">Duration in days</Label>
						<Input
							id="work-duration-days"
							type="number"
							min={1}
							max={3650}
							step={1}
							value={duration}
							onChange={(event) => setDuration(event.target.value)}
						/>
					</div>
					{save.isError ? (
						<div className="grid gap-2">
							<Text tone="error">{save.error.message}</Text>
							<Button
								type="button"
								variant="secondary"
								onClick={async () => {
									await refresh();
									close();
								}}
							>
								Reload latest
							</Button>
						</div>
					) : null}
					<DialogFooter>
						<Button
							loading={save.isPending}
							type="submit"
							disabled={save.isPending || save.isError}
						>
							Save dates
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function WorkspaceWorkPanel({ workspaceId }: { workspaceId: string }) {
	const queryClient = useQueryClient();
	const links = useQuery(workspaceWorkProjectsQueryOptions(workspaceId));
	const projects = useQuery(projectListQueryOptions(100));
	const [projectId, setProjectId] = useState("all");
	const [epicId, setEpicId] = useState("all");
	const [boardGrouping, setBoardGrouping] = useState("status");
	const [view, setView] = useState<WorkView>("list");
	const [search, setSearch] = useState("");
	const [status, setStatus] = useState("all");
	const [hideEmpty, setHideEmpty] = useState(true);
	const [manage, setManage] = useState(false);
	const [projectSearch, setProjectSearch] = useState("");
	const [projectOffset, setProjectOffset] = useState(0);
	const projectResults = useQuery({
		...projectListQueryOptions(100, {
			...(projectSearch.trim() ? { search: projectSearch.trim() } : {}),
			...(projectOffset ? { offset: projectOffset } : {}),
		}),
		enabled: manage,
	});
	const [removing, setRemoving] = useState<{ id: string; name: string } | null>(
		null,
	);
	const [scheduledItem, setScheduledItem] = useState<WorkItem | null>(null);
	const linked = links.data?.items ?? [];
	const linkedProjectQueries = useQueries({
		queries: linked
			.filter(
				(link) =>
					!projects.data?.data.some((project) => project.id === link.projectId),
			)
			.map((link) =>
				osQuery.projects.get.queryOptions({ input: { id: link.projectId } }),
			),
	});
	const knownProjects = [
		...(projects.data?.data ?? []),
		...(projectResults.data?.data ?? []),
		...linkedProjectQueries.flatMap((query) =>
			query.data ? [query.data] : [],
		),
	];
	const effectiveProjectId = linked.some((link) => link.projectId === projectId)
		? projectId
		: "all";
	const visibleIds = linked
		.filter(
			(link) =>
				effectiveProjectId === "all" || link.projectId === effectiveProjectId,
		)
		.map((link) => link.projectId);
	const firstPages = useQueries({
		queries: visibleIds.map((id) => workspaceWorkItemsQueryOptions(id)),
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
	const projectName = (id: string | null) =>
		knownProjects.find((project) => project.id === id)?.name ??
		"Linked project";
	const managerProjects = [
		...(projectResults.data?.data ?? []),
		...(projectSearch.trim() || projectOffset ? [] : linked)
			.filter(
				(link) =>
					!projectResults.data?.data.some(
						(project) => project.id === link.projectId,
					),
			)
			.map(
				(link) =>
					knownProjects.find((project) => project.id === link.projectId) ?? {
						id: link.projectId,
						name: "Linked project",
						key: link.projectId,
					},
			),
	].sort(
		(a, b) =>
			Number(linked.some((link) => link.projectId === b.id)) -
			Number(linked.some((link) => link.projectId === a.id)),
	);
	const refreshLinks = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.work.listProjects.key(),
		});
	const reconcileLink = async ({
		link,
	}: Awaited<ReturnType<typeof osApi.osWorkspaces.work.attachProject>>) => {
		const queryKey = workspaceWorkProjectsQueryOptions(workspaceId).queryKey;
		await queryClient.cancelQueries({ queryKey, exact: true });
		queryClient.setQueryData(queryKey, (current: typeof links.data) => ({
			truncated: current?.truncated ?? false,
			items: [
				...(current?.items ?? []).filter(
					(entry) => entry.projectId !== link.projectId,
				),
				...(link.status === "active" ? [link] : []),
			],
		}));
		await refreshLinks();
	};
	const attach = useMutation({
		mutationFn: (id: string) =>
			osApi.osWorkspaces.work.attachProject({ workspaceId, projectId: id }),
		onSuccess: reconcileLink,
		onError: () => {
			void refreshLinks();
		},
	});
	const remove = useMutation({
		mutationFn: (id: string) => {
			const link = linked.find((entry) => entry.projectId === id);
			if (!link) throw new Error("Project is no longer linked");
			return osApi.osWorkspaces.work.removeProject({
				workspaceId,
				projectId: id,
				expectedUpdatedAt: link.updatedAt,
			});
		},
		onSuccess: async (result) => {
			setRemoving(null);
			await reconcileLink(result);
		},
		onError: () => {
			void refreshLinks();
		},
	});
	const removingTotal = removing
		? firstPages[visibleIds.indexOf(removing.id)]?.data?.pagination.total
		: undefined;
	const groups = STATUSES.map((disposition) => ({
		disposition,
		items: work.filter((item) => workProgress(item, attempts) === disposition),
	}));
	const boardGroups =
		boardGrouping === "epic"
			? [
					...epics
						.filter(
							(epic) =>
								effectiveEpicId === "all" || epic.id === effectiveEpicId,
						)
						.map((epic) => ({
							id: epic.id,
							title: epic.title,
							items: work.filter((item) =>
								item.epics?.some((membership) => membership.id === epic.id),
							),
						})),
					...(effectiveEpicId === "all"
						? [
								{
									id: "none",
									title: "No epic",
									items: work.filter((item) => !item.epics?.length),
								},
							]
						: []),
				]
			: groups.map((group) => ({
					id: group.disposition,
					title: label(group.disposition),
					items: group.items,
				}));
	const scheduled = work.filter(
		(item) => item.startAt && Number.isFinite(Date.parse(item.startAt)),
	);
	const unscheduled = work.filter((item) => !item.startAt);
	const starts = scheduled.map((item) => Date.parse(item.startAt!));
	const rangeStart = starts.length
		? Math.floor(Math.min(...starts) / DAY) * DAY
		: Math.floor(Date.now() / DAY) * DAY;
	const rangeEnd = Math.max(
		rangeStart + 7 * DAY,
		...scheduled.map(
			(item) => Date.parse(item.startAt!) + (item.durationDays ?? 1) * DAY,
		),
	);
	const span = rangeEnd - rangeStart;
	const row = (item: WorkItem) => (
		<WorkspaceListRow key={item.id} className="flex-wrap gap-y-1">
			<div className="min-w-0 flex-1 basis-48">
				<ItemLink item={item} />
				{effectiveProjectId === "all" && visibleIds.length > 1 ? (
					<Text role="label" tone="secondary" className="mt-0.5">
						{projectName(item.projectId)}
					</Text>
				) : null}
			</div>
			<Text role="label" tone="secondary" className="w-16">
				{label(item.priority)}
			</Text>
			{canSchedule(item) ? (
				<Button
					size="sm"
					variant="ghost"
					aria-label={`Schedule ${item.title}`}
					onClick={() => setScheduledItem(item)}
				>
					{item.startAt ? dateLabel(item.startAt) : "Schedule"}
				</Button>
			) : (
				<Text role="caption" tone="secondary">
					{item.startAt ? dateLabel(item.startAt) : "Unscheduled"}
				</Text>
			)}
		</WorkspaceListRow>
	);

	return (
		<section
			aria-label="Workspace Work"
			className="min-h-0 min-w-0 flex-1 overflow-auto"
		>
			<WorkspacePaneHeader
				title="Work"
				actions={
					<Button variant="ghost" size="sm" onClick={() => setManage(true)}>
						Manage projects
					</Button>
				}
			>
				<div className="flex flex-wrap items-center gap-2">
					<Picker
						name="Work project"
						value={effectiveProjectId}
						onChange={(id) => {
							setProjectId(id);
							setEpicId("all");
						}}
						options={[
							{ value: "all", label: "All projects" },
							...linked.map((link) => ({
								value: link.projectId,
								label: projectName(link.projectId),
							})),
						]}
					/>
					<Picker
						name="Work epic"
						value={effectiveEpicId}
						onChange={setEpicId}
						options={[
							{ value: "all", label: "All epics" },
							...epics.map((epic) => ({ value: epic.id, label: epic.title })),
						]}
					/>
					<SegmentedControl
						ariaLabel="Work view"
						compact
						options={VIEWS}
						value={view}
						onValueChange={setView}
					/>
					<div className="w-full sm:ml-auto sm:w-44">
						<Input
							size="sm"
							aria-label="Search work"
							placeholder="Search work…"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
						/>
					</div>
					<Picker
						name="Work status"
						value={status}
						onChange={setStatus}
						options={[
							{ value: "all", label: "All statuses" },
							...STATUSES.map((value) => ({ value, label: label(value) })),
						]}
					/>
					{view === "board" ? (
						<>
							<Picker
								name="Board grouping"
								value={boardGrouping}
								onChange={setBoardGrouping}
								options={[
									{ value: "status", label: "Group by status" },
									{ value: "epic", label: "Group by epic" },
								]}
							/>
							<Button
								size="sm"
								variant="ghost"
								aria-pressed={hideEmpty}
								onClick={() => setHideEmpty(!hideEmpty)}
							>
								{hideEmpty ? "Show empty groups" : "Hide empty groups"}
							</Button>
						</>
					) : null}
				</div>
			</WorkspacePaneHeader>
			<div className="grid gap-5 p-4 md:p-6">
				{attemptQueries.some(
					(query) => query.isError || query.data?.hasMore,
				) ? (
					<Text role="caption" tone="secondary">
						Some live progress is unavailable; work without a current attempt
						shows its accepted status.
					</Text>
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
						<Button size="sm" onClick={() => setManage(true)}>
							<LinkSimple size={16} aria-hidden />
							Link a project
						</Button>
					</Empty>
				) : !work.length ? (
					<Empty
						appearance="quiet"
						title={
							hasFilters
								? "No work matches these filters."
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
				) : view === "list" ? (
					groups
						.filter((group) => group.items.length)
						.map((group) => (
							<section
								key={group.disposition}
								aria-label={label(group.disposition)}
							>
								<SectionTitle className="mb-2">
									{label(group.disposition)}{" "}
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="ml-1"
									>
										{group.items.length}
									</Text>
								</SectionTitle>
								<Collection aria-label={label(group.disposition)}>
									{group.items.map(row)}
								</Collection>
							</section>
						))
				) : view === "board" ? (
					<div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start sm:overflow-x-auto sm:pb-3">
						{boardGroups
							.filter((group) => !hideEmpty || group.items.length)
							.map((group) => (
								<section
									key={group.id}
									className="min-w-0 w-full sm:w-72 sm:shrink-0"
									aria-label={group.title}
								>
									<SectionTitle className="mb-3 [overflow-wrap:anywhere]">
										{group.title}{" "}
										<Text
											as="span"
											role="label"
											tone="secondary"
											className="ml-1"
										>
											{group.items.length}
										</Text>
									</SectionTitle>
									<div className="grid gap-2">
										{group.items.map((item) => (
											<Card key={item.id} size="sm">
												<CardContent className="grid gap-3">
													<ItemLink item={item} />
													{item.blockers?.map((blocker) => (
														<Text
															key={blocker.id}
															role="caption"
															tone="secondary"
														>
															Blocked by{" "}
															<Link
																href={`/work/items/${blocker.id}`}
																className="[overflow-wrap:anywhere]"
															>
																{blocker.title}
															</Link>
														</Text>
													))}
													<div className="flex items-center justify-between gap-2">
														<Text role="label" tone="secondary">
															{label(item.priority)}
														</Text>
														{canSchedule(item) ? (
															<Button
																size="sm"
																variant="ghost"
																aria-label={`Schedule ${item.title}`}
																onClick={() => setScheduledItem(item)}
															>
																{item.startAt
																	? dateLabel(item.startAt)
																	: "Schedule"}
															</Button>
														) : (
															<Text role="caption" tone="secondary">
																{item.startAt
																	? dateLabel(item.startAt)
																	: "Unscheduled"}
															</Text>
														)}
													</div>
												</CardContent>
											</Card>
										))}
										{!group.items.length ? (
											<Text role="caption" tone="secondary">
												No work
											</Text>
										) : null}
									</div>
								</section>
							))}
					</div>
				) : (
					<>
						{scheduled.length ? (
							<Surface
								render={<section />}
								aria-label="Scheduled work"
								className="min-w-0"
							>
								<div className="hidden grid-cols-[16rem_minmax(0,1fr)] border-b border-kumo-line sm:grid">
									<Text role="label" tone="secondary" className="p-3">
										Scheduled work
									</Text>
									<div className="grid grid-cols-7 border-l border-kumo-line">
										{Array.from({ length: 7 }, (_, index) => (
											<Text
												role="label"
												tone="secondary"
												key={index}
												className="border-l border-kumo-line px-2 py-3 first:border-l-0"
											>
												{dateLabel(rangeStart + (span * index) / 7)}
											</Text>
										))}
									</div>
								</div>
								{scheduled.map((item) => {
									const duration = item.durationDays ?? 1;
									const dates = `${dateLabel(item.startAt!)} · ${duration} ${duration === 1 ? "day" : "days"}`;
									const barClassName =
										"min-w-0 sm:absolute sm:top-2 sm:left-[var(--timeline-start)] sm:w-[var(--timeline-width)] sm:overflow-hidden";
									return (
										<div
											key={item.id}
											className="grid min-w-0 gap-2 border-b border-kumo-line p-3 last:border-b-0 sm:grid-cols-[16rem_minmax(0,1fr)] sm:gap-0 sm:p-0"
											style={
												{
													"--timeline-start": `${((Date.parse(item.startAt!) - rangeStart) / span) * 100}%`,
													"--timeline-width": `${((duration * DAY) / span) * 100}%`,
												} as CSSProperties
											}
										>
											<div className="min-w-0 sm:p-3">
												<ItemLink item={item} />
											</div>
											<div className="relative min-w-0 sm:min-h-12 sm:border-l sm:border-kumo-line sm:bg-[linear-gradient(to_right,var(--color-kumo-line)_1px,transparent_1px)] sm:bg-[size:14.285714%_100%]">
												<Text
													role="label"
													tone="secondary"
													className="mb-2 sm:hidden"
												>
													{dates}
												</Text>
												{canSchedule(item) ? (
													<Button
														variant="default"
														size="sm"
														className={barClassName}
														aria-label={`Schedule ${item.title}`}
														title={`${item.title}: ${dates}`}
														onClick={() => setScheduledItem(item)}
													>
														<span className="sm:hidden">Edit dates</span>
														<span className="hidden sm:inline">
															{duration}d
														</span>
													</Button>
												) : (
													<Badge
														variant="secondary"
														className={`${barClassName} hidden sm:inline-flex`}
														title={`${item.title}: ${dates}`}
													>
														{duration}d
													</Badge>
												)}
											</div>
										</div>
									);
								})}
							</Surface>
						) : (
							<Text tone="secondary">
								Schedule a work item to start your timeline.
							</Text>
						)}
						{unscheduled.length ? (
							<section aria-label="Unscheduled work">
								<SectionTitle className="mb-2">
									Unscheduled{" "}
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="ml-1"
									>
										{unscheduled.length}
									</Text>
								</SectionTitle>
								<Collection aria-label="Unscheduled work">
									{unscheduled.map(row)}
								</Collection>
							</section>
						) : null}
						{datedEpics.length ? (
							<div className="flex flex-wrap gap-2" data-timeline-epics>
								{datedEpics.map((epic) => (
									<Badge key={epic.id} variant="outline">
										◆ {epic.title} · {dateLabel(epic.targetResolutionAt!)}
									</Badge>
								))}
							</div>
						) : null}
					</>
				)}
			</div>
			<Dialog open={manage} onOpenChange={setManage}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Manage projects</DialogTitle>
						<DialogDescription>
							Link projects to see their work in this workspace.
						</DialogDescription>
					</DialogHeader>
					<Input
						aria-label="Search projects"
						placeholder="Search projects…"
						value={projectSearch}
						maxLength={200}
						onChange={(event) => {
							setProjectSearch(event.target.value);
							setProjectOffset(0);
						}}
					/>
					{projectResults.isError ? (
						<LoadError
							error={projectResults.error}
							onRetry={() => void projectResults.refetch()}
							retrying={projectResults.isFetching}
							title="Projects could not be loaded"
						/>
					) : null}
					{attach.isError ? (
						<Text tone="error">{attach.error?.message}</Text>
					) : null}
					{projectResults.isPending ? (
						<LoadingArea
							className="h-16"
							size="base"
							label="Loading projects"
						/>
					) : !projectResults.isError && !managerProjects.length ? (
						<Text tone="secondary">No projects match your search.</Text>
					) : null}
					<Collection appearance="inline" className="max-h-80 overflow-y-auto">
						{managerProjects.map((project) => {
							const isLinked = linked.some(
								(link) => link.projectId === project.id,
							);
							return (
								<WorkspaceListRow key={project.id}>
									<div className="min-w-0 flex-1">
										<Text weight="medium">{project.name}</Text>
										<Text role="label" tone="secondary">
											{project.key}
										</Text>
									</div>
									<Button
										size="sm"
										variant={isLinked ? "ghost" : "secondary"}
										disabled={attach.isPending || remove.isPending}
										aria-label={`${isLinked ? "Remove" : "Link"} ${project.name}`}
										onClick={() => {
											if (!isLinked) return attach.mutate(project.id);
											remove.reset();
											setRemoving({ id: project.id, name: project.name });
										}}
									>
										{isLinked ? "Remove" : "Link"}
									</Button>
								</WorkspaceListRow>
							);
						})}
					</Collection>
					{projectOffset || projectResults.data?.pagination.hasMore ? (
						<DialogFooter>
							<Button
								variant="secondary"
								disabled={!projectOffset || projectResults.isFetching}
								onClick={() =>
									setProjectOffset((offset) => Math.max(0, offset - 100))
								}
							>
								Previous projects
							</Button>
							<Button
								variant="secondary"
								disabled={
									!projectResults.data?.pagination.hasMore ||
									projectResults.isFetching
								}
								onClick={() => setProjectOffset((offset) => offset + 100)}
							>
								Next projects
							</Button>
						</DialogFooter>
					) : null}
				</DialogContent>
			</Dialog>
			<ConfirmDialog
				open={removing !== null}
				onOpenChange={(open) => !open && setRemoving(null)}
				title={`Remove ${removing?.name ?? "this project"} from this workspace?`}
				description={
					removingTotal === undefined
						? "Its Work items will stop showing in this workspace. The project and its Work items are not changed, and you can link it again."
						: `${removingTotal} Work ${removingTotal === 1 ? "item" : "items"} will stop showing in this workspace. The project and its Work items are not changed, and you can link it again.`
				}
				confirmLabel="Remove from workspace"
				pendingLabel="Removing…"
				retryLabel="Try again"
				cancelLabel="Keep linked"
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => removing && remove.mutate(removing.id)}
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
