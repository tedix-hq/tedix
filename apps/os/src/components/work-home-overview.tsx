import { SegmentedControl } from "@/components/kumo/segmented-control";
import { WorkLayoutRegion } from "./work-layout";
import { WorkGraphHealth } from "./work-graph-health";
import { WorkOutcomePanels } from "./work-outcome-panels";
import { ActivityOwnerOverview } from "./activity-owner-overview";
import { PencilSimple, Pulse, SlidersHorizontal } from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { ActivityFeedConfigSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { ActivityRunningNow } from "./activity-running-now";
import { Card, CardContent, CardHeader, CardTitle } from "./kumo/card";
import { Link } from "./kumo/link";
import {
	Collection,
	PageGrid,
	PageSection,
	PageToolbar,
} from "@/components/kumo/page";
import { Surface } from "./kumo/surface";
import { Text } from "./kumo/text";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";
import { osQuery } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workItemPagesQueryOptions } from "@/lib/query-options/work";
import { useOsPreferences } from "@/lib/use-os-preferences";
import { EMPTY_FEED_PREFERENCES } from "@tedix/api-contract/utils/activity-feed";
import { plainFeedText } from "@tedix/api-contract/utils/activity-feed-text";
import { WorkItemCommentComposer } from "./work-item-comment-composer";
import { Button } from "./kumo/button";
import { Checkbox } from "./kumo/checkbox";
import { Empty } from "./kumo/empty";
import { Input } from "./kumo/input";
import { Skeleton } from "./kumo/skeleton";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "./kumo/collapsible";
import { Label } from "./kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";
import { workRefreshOptions } from "@/lib/work-refresh";
import { absoluteDate } from "@/lib/time";
import { workStatusDetail } from "@/lib/work-display";
import { workHomeMattersThrough } from "@/lib/work-home-overview";
import { useState, type ReactNode } from "react";

const ORGANIZATION_ACTIVITY_CONFIG = ActivityFeedConfigSchema.parse({
	version: 1,
	scope: "organization",
	projects: [],
});

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<Card aria-label={title} className="min-w-0">
			<CardHeader>
				<CardTitle>{title}</CardTitle>
			</CardHeader>
			<CardContent className="grid min-w-0 gap-3">{children}</CardContent>
		</Card>
	);
}

function Row({
	href,
	label,
	detail,
}: {
	href: string;
	label: string;
	detail: ReactNode;
}) {
	return (
		<li className="grid gap-1 py-3">
			<Link variant="record" href={href}>
				{label}
			</Link>
			<Text tone="secondary">{detail}</Text>
		</li>
	);
}

function ProjectPickerSkeleton() {
	return (
		<div className="grid gap-2" role="status" aria-label="Loading projects">
			{Array.from({ length: 4 }, (_, index) => (
				<div key={index} className="flex items-center gap-2">
					<Skeleton className="size-4 shrink-0" />
					<Skeleton className="h-4 w-40" />
				</div>
			))}
		</div>
	);
}

function projectKey(name: string) {
	return (
		name
			.trim()
			.replace(/[^A-Za-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "project"
	);
}

function CreateProjectEmpty() {
	const queryClient = useQueryClient();
	const [creating, setCreating] = useState(false);
	const [name, setName] = useState("");
	const create = useMutation({
		mutationFn: (value: string) =>
			osApi.projects.create({ name: value, key: projectKey(value) }),
		onSuccess: async () => {
			setName("");
			setCreating(false);
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.projects() });
		},
	});
	const trimmed = name.trim();
	return (
		<Empty
			appearance="quiet"
			title="No projects yet"
			description="Create a project to follow its activity here."
		>
			{creating ? (
				<form
					className="flex w-full flex-wrap items-center justify-center gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (trimmed && !create.isPending) create.mutate(trimmed);
					}}
				>
					<Input
						aria-label="Project name"
						placeholder="Project name"
						maxLength={200}
						value={name}
						onChange={(event) => setName(event.target.value)}
					/>
					<Button
						type="submit"
						size="sm"
						disabled={!trimmed || create.isPending}
					>
						{create.isPending ? "Creating…" : "Create"}
					</Button>
				</form>
			) : (
				<Button size="sm" onClick={() => setCreating(true)}>
					Create project
				</Button>
			)}
			{create.isError && (
				<Text role="body">Could not create the project. Try again.</Text>
			)}
		</Empty>
	);
}

/** Each section stays a glance; its link opens the full list. */
const SECTION_ROWS = 5;

const recoveryReason: Record<string, string> = {
	dependencies_blocked: "A dependency is not finished",
	latest_attempt_failed: "The last run failed",
	latest_attempt_expired: "The last run timed out",
	attempt_lease_elapsed: "The run stopped reporting",
};

/** The last tasks you commented on stay one tap away above newer posts. */
function YourDiscussions() {
	const profile = useQuery(userProfileQueryOptions());
	const comments = useQuery({
		...osQuery.workItems.listActivity.queryOptions({
			input: { eventTypes: ["comment"], limit: 150 },
		}),
		...workRefreshOptions,
		enabled: !!profile.data,
	});
	const seen = new Set<string>();
	const recent = (comments.data?.events ?? [])
		.filter(
			(event) =>
				event.authorType === "user" &&
				event.authorId === profile.data?.id &&
				!seen.has(event.workItemId) &&
				seen.add(event.workItemId),
		)
		.slice(0, 3);
	if (!recent.length) return null;
	return (
		<nav
			aria-label="Your discussions"
			className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 overflow-hidden"
		>
			<Text as="span" tone="secondary">
				Your discussions
			</Text>
			{recent.map((event) => (
				<Link
					key={event.workItemId}
					href={`/work/items/${event.workItemId}`}
					variant="record"
					className="block max-w-full min-w-0 truncate text-kumo-default"
				>
					{plainFeedText(event.workItemTitle) || event.workItemTitle}
				</Link>
			))}
		</nav>
	);
}

function ShareUpdate({ onPosted }: { onPosted: () => void }) {
	const [itemId, setItemId] = useState("");
	const list = useInfiniteQuery(workItemPagesQueryOptions({}));
	const tasks = list.data?.pages.flatMap((page) => page.data) ?? [];
	return (
		<Surface
			render={<section aria-label="Share an update" />}
			className="grid gap-3 p-4"
		>
			{list.isError && (
				<WorkReadFailure
					title="Could not load tasks"
					error={list.error}
					onRetry={() => list.refetch()}
				/>
			)}
			{list.isSuccess && tasks.length === 0 ? (
				<Text as="p" tone="secondary">
					No tasks yet. Create a task to share an update.
				</Text>
			) : (
				<div className="grid gap-1">
					<Label htmlFor="work-home-post-task">Task</Label>
					<Select
						value={itemId}
						onValueChange={(value) => setItemId(value ?? "")}
					>
						<SelectTrigger
							id="work-home-post-task"
							aria-label="Task"
							className="min-w-0 w-full"
						>
							<SelectValue
								placeholder={
									list.isPending ? "Loading tasks…" : "Choose a task"
								}
							/>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="">
								{list.isPending ? "Loading tasks…" : "Choose a task"}
							</SelectItem>
							{tasks.map((task) => (
								<SelectItem key={task.id} value={task.id}>
									{task.title}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			)}
			{list.hasNextPage && (
				<Button
					variant="ghost"
					disabled={list.isFetchingNextPage}
					onClick={() => list.fetchNextPage()}
				>
					More tasks
				</Button>
			)}
			{itemId && (
				<WorkItemCommentComposer
					key={itemId}
					itemId={itemId}
					onPosted={onPosted}
				/>
			)}
		</Surface>
	);
}

export function WorkHomeOverview({ children }: { children?: ReactNode }) {
	const { query, save } = useOsPreferences();
	const preferences = query.data?.preferences;
	const projects = preferences?.activityFeed?.projectIds ?? [];
	const following =
		projects.length > 0 && preferences?.activityOverviewScope !== "all";
	const [sharing, setSharing] = useState(false);
	const [posted, setPosted] = useState(false);
	const [pick, setPick] = useState(false);
	const [running, setRunning] = useState(false);
	const [details, setDetails] = useState(false);
	const [offset, setOffset] = useState(0);
	const available = useQuery({
		...projectListQueryOptions(50, { offset }),
		enabled: pick,
	});
	function choose(scope: "all" | "following", ids = projects) {
		if (!preferences || save.isPending) return;
		save.mutate({
			...preferences,
			activityOverviewScope: scope,
			activityFeed: {
				...(preferences.activityFeed ?? EMPTY_FEED_PREFERENCES),
				projectIds: ids,
			},
		});
	}
	return (
		<PageSection
			aria-label="Work overview"
			className="mx-auto grid w-full max-w-[44rem] gap-3 pb-6"
		>
			<WorkGraphHealth />
			<WorkOutcomePanels />
			<WorkLayoutRegion
				region="overview"
				slots={{
					toolbar: (
						<>
							<PageToolbar
								appearance="inline"
								className="activity-toolbar flex-row flex-wrap items-center justify-start gap-1 border-b border-kumo-line lg:flex-wrap lg:justify-start"
							>
								<SegmentedControl
									ariaLabel="Activity scope"
									disabled={!preferences || save.isPending}
									value={following ? "following" : "all"}
									onValueChange={(next) =>
										next === "all"
											? choose("all")
											: projects.length
												? choose("following")
												: setPick(true)
									}
									options={[
										{ value: "following", label: "Following" },
										{ value: "all", label: "All work" },
									]}
								/>
								<Button
									size="sm"
									variant="ghost"
									className="ms-auto"
									aria-label="Running now"
									title="Running now"
									aria-expanded={running}
									onClick={() => setRunning(!running)}
								>
									<Pulse aria-hidden className="size-5" />
									<span className="max-sm:sr-only">Running now</span>
								</Button>
								<Button
									size="sm"
									variant="ghost"
									aria-label="Choose projects"
									title="Choose projects"
									aria-expanded={pick}
									onClick={() => setPick(!pick)}
								>
									<SlidersHorizontal aria-hidden className="size-5" />
									<span className="sr-only">Choose projects</span>
								</Button>
								<Button
									size="sm"
									aria-label="Share an update"
									title="Share an update"
									aria-expanded={sharing}
									onClick={() => {
										setPosted(false);
										setSharing(!sharing);
									}}
								>
									<PencilSimple aria-hidden className="size-5" />
									<span className="max-sm:sr-only">Share an update</span>
								</Button>
							</PageToolbar>
							{sharing && (
								<ShareUpdate
									onPosted={() => {
										setPosted(true);
										setSharing(false);
									}}
								/>
							)}
							{posted && <p role="status">Update posted.</p>}
							{pick && (
								<fieldset className="grid max-h-64 gap-2 overflow-auto">
									<legend>Projects to follow</legend>
									{available.isPending && <ProjectPickerSkeleton />}
									{available.isError && (
										<WorkReadFailure
											title="Could not load projects"
											error={available.error}
											onRetry={() => available.refetch()}
										/>
									)}
									{available.data &&
										available.data.data.length === 0 &&
										offset === 0 && <CreateProjectEmpty />}
									{available.data?.data.map((project) => (
										<Checkbox
											key={project.id}
											label={project.name}
											checked={projects.includes(project.id)}
											disabled={!preferences || save.isPending}
											onCheckedChange={(checked) =>
												choose(
													"following",
													checked
														? [...projects, project.id]
														: projects.filter((id) => id !== project.id),
												)
											}
										/>
									))}
									{(offset > 0 || available.data?.pagination.hasMore) && (
										<div className="flex gap-2">
											<Button
												size="sm"
												variant="ghost"
												disabled={!offset}
												onClick={() => setOffset((n) => Math.max(0, n - 50))}
											>
												Previous projects
											</Button>
											<Button
												size="sm"
												variant="ghost"
												disabled={!available.data?.pagination.hasMore}
												onClick={() => setOffset((n) => n + 50)}
											>
												More projects
											</Button>
										</div>
									)}
								</fieldset>
							)}
							{save.isError && (
								<Text role="body">
									Could not save your Activity preference. Try again.
								</Text>
							)}
						</>
					),
					running: running && (
						<div>
							<ActivityOwnerOverview
								projectIds={following ? projects : undefined}
							/>

							<ActivityRunningNow
								config={ORGANIZATION_ACTIVITY_CONFIG}
								followedProjects={following ? projects : undefined}
							/>
							<Collapsible open={details} onOpenChange={setDetails}>
								<CollapsibleDefaultTrigger>
									Stuck and upcoming work
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									{details && <OverviewSections />}
								</CollapsibleDefaultContent>
							</Collapsible>
						</div>
					),
					posts: (
						<>
							<YourDiscussions />
							<div
								aria-label="Recent activity"
								className="activity-posts min-w-0"
							>
								{children}
							</div>
						</>
					),
				}}
			/>
		</PageSection>
	);
}

function OverviewSections() {
	const [now] = useState(() => new Date());
	const mattersThrough = workHomeMattersThrough(now);
	const readiness = useQuery({
		...osQuery.workItems.listReadinessProjection.queryOptions({
			input: { limit: 50 },
		}),
		...workRefreshOptions,
	});
	const recovery = useQuery({
		...osQuery.workItems.listRecoveryProjection.queryOptions({
			input: { limit: 100 },
		}),
		...workRefreshOptions,
	});
	const matters = useQuery({
		...osQuery.workItems.list.queryOptions({
			input: {
				disposition: "accepted",
				mattersThrough,
				limit: 50,
			},
		}),
		...workRefreshOptions,
	});

	const stuck = new Map<
		string,
		{ id: string; title: string; reason: string }
	>();
	for (const row of readiness.data?.data ?? []) {
		// Running work and work waiting for its start date are not stuck.
		if (
			row.readiness.ready ||
			row.readiness.state === "already_running" ||
			row.readiness.state === "landed_verifying" ||
			row.readiness.state === "not_before"
		)
			continue;
		stuck.set(row.workItem.id, {
			id: row.workItem.id,
			title: row.workItem.title,
			reason:
				row.readiness.reasons[0]?.detail ??
				"Readiness could not be established",
		});
	}
	for (const row of recovery.data?.data ?? []) {
		if (stuck.has(row.id)) continue;
		stuck.set(row.id, {
			id: row.id,
			title: row.title,
			reason: row.signals
				.map((signal) =>
					signal === "dispatch_held"
						? `The runner stopped: ${row.dispatchHoldReason}`
						: recoveryReason[signal],
				)
				.join(" · "),
		});
	}
	const stuckFailed = readiness.isError || recovery.isError;

	return (
		<PageGrid className="items-start">
			<Section title="Stuck">
				{stuckFailed && (
					<WorkReadFailure
						title="Stuck Work unavailable"
						error={readiness.error ?? recovery.error}
						onRetry={() => {
							void Promise.all([readiness.refetch(), recovery.refetch()]);
						}}
						retrying={readiness.isFetching || recovery.isFetching}
					/>
				)}
				{stuck.size ? (
					<Collection appearance="inline" aria-label="Stuck Work">
						{[...stuck.values()].slice(0, SECTION_ROWS).map((row) => (
							<Row
								key={row.id}
								href={`/work/items/${encodeURIComponent(row.id)}`}
								label={row.title}
								detail={workStatusDetail(row.reason)}
							/>
						))}
					</Collection>
				) : readiness.isPending || recovery.isPending ? (
					<WorkListSkeleton label="Checking stuck Work" />
				) : stuckFailed ? null : (
					<Text tone="secondary">Nothing is blocked.</Text>
				)}
				{(stuck.size > SECTION_ROWS ||
					readiness.data?.hasMore ||
					recovery.data?.hasMore) && (
					<Link href="/work?tab=in-progress">More stuck work</Link>
				)}
			</Section>

			<Section title="This week">
				<Text tone="secondary">Due soon or high priority.</Text>
				{matters.isError && (
					<WorkReadFailure
						title="This week's Work unavailable"
						error={matters.error}
						onRetry={() => matters.refetch()}
						retrying={matters.isFetching}
					/>
				)}
				{matters.data?.data.length ? (
					<Collection appearance="inline" aria-label="This week's Work">
						{matters.data.data.slice(0, SECTION_ROWS).map((row) => {
							const dueAt = row.deadline ?? row.dueDate;
							const reason = [
								row.priority === "urgent"
									? "Urgent priority"
									: row.priority === "high"
										? "High priority"
										: null,
								dueAt ? `Due ${absoluteDate(dueAt)}` : null,
							]
								.filter(Boolean)
								.join(" · ");
							return (
								<Row
									key={row.id}
									href={`/work/items/${encodeURIComponent(row.id)}`}
									label={row.title}
									detail={reason}
								/>
							);
						})}
					</Collection>
				) : matters.isPending ? (
					<WorkListSkeleton label="Checking this week's Work" />
				) : matters.isError ? null : (
					<Text tone="secondary">
						Nothing is due within seven days or marked high or critical
						priority.
					</Text>
				)}
				{((matters.data?.data.length ?? 0) > SECTION_ROWS ||
					matters.data?.pagination.hasMore) && (
					<Link href="/work?tab=planned&status=accepted">
						All accepted work
					</Link>
				)}
			</Section>
		</PageGrid>
	);
}
