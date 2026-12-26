import { hasWords } from "@tedix/api-contract/utils/search-words";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { WorkMapActor } from "@tedix/api-contract/schemas/work-map";
import type { ReactNode } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ListLayout } from "@/components/kumo/page-shell";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workItemsReadinessQueryOptions } from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import {
	workGroupScopeFilters,
	workTitleFilter,
	type ProgressView,
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { type RunningWorkRow, useRunningWork } from "@/lib/running-work";
import { relativeTime } from "@/lib/time";
import { sessionHarness } from "@/lib/work-actor";
import {
	agentName,
	inProgressRows,
	PROGRESS_VIEW_GROUPS,
	type InProgressGroup,
	type InProgressRow,
} from "./work-in-progress-rows";
import type { QueuedCheck } from "./work-wait-reasons";

export type {
	InProgressGroup,
	InProgressRow,
	QueuedReadiness,
} from "./work-in-progress-rows";

/** Work stops counting as moving after this many quiet hours. */
export const STALLED_AFTER_HOURS = 12;

const GROUPS: readonly {
	id: InProgressGroup;
	title: string;
	description: string;
	badge: BadgeVariant;
}[] = [
	{
		id: "working",
		title: "Running",
		description: "An agent is working on these now.",
		badge: "success",
	},
	{
		id: "waiting",
		title: "Waiting for you",
		description: "Work that cannot go on until you answer.",
		badge: "warning",
	},
	{
		id: "ready",
		title: "Ready to start",
		description: "Ready to start and waiting for an agent.",
		badge: "info",
	},
	{
		id: "queued",
		title: "Cannot start yet",
		description: "Not started yet, with what it is waiting for.",
		badge: "secondary",
	},
	{
		id: "stuck",
		title: "Stuck",
		description: "Work that stopped moving and needs someone to act.",
		badge: "error",
	},
];

export function useInProgress(search: WorkHomeSearch = {}) {
	const titleContains = workTitleFilter(search.q);
	// Why comes from the classified row. A title-only query would drop its matches.
	const stuckText =
		search.tab === "in-progress" && search.show === "stuck"
			? titleContains
			: undefined;
	const scoped = Boolean(search.group || titleContains || search.project);
	const query = useQuery({
		...workMapQueryOptions(STALLED_AFTER_HOURS, {
			...workGroupScopeFilters(search.group),
			...(titleContains && !stuckText ? { titleContains } : {}),
			...(search.project ? { projectId: search.project } : {}),
		}),
		meta: LIVE_QUERY_META,
	});
	const viewer = useQuery(userProfileQueryOptions());
	const running = useRunningWork(search.project ? [search.project] : undefined);
	const runningIds = new Set(running.rows.map((row) => row.workItem.id));
	const checkedIds = query.data
		? inProgressRows(query.data, viewer.data?.id, runningIds)
				.filter((row) => row.checked)
				.map((row) => row.id)
				.sort()
		: [];
	const chunks: string[][] = [];
	for (let start = 0; start < checkedIds.length; start += 50)
		chunks.push(checkedIds.slice(start, start + 50));
	const checks = useQueries({
		queries: chunks.map((ids) => ({
			...workItemsReadinessQueryOptions(ids),
			meta: LIVE_QUERY_META,
		})),
	});
	// A failed check falls back to the Work map's own reason, never to "ready".
	const readiness = new Map<string, QueuedCheck | null>();
	checks.forEach((check, index) => {
		if (!check.data && !check.isError) return;
		for (const id of chunks[index] ?? []) readiness.set(id, null);
		for (const { workItem, readiness: value } of check.data?.data ?? [])
			readiness.set(workItem.id, value);
	});
	const mapped =
		query.data && running.ready
			? inProgressRows(query.data, viewer.data?.id, runningIds, readiness)
			: undefined;
	const mappedIds = new Set(mapped?.map((row) => row.id));
	const allRows = mapped && [
		...mapped,
		// The map holds the newest open tasks only. Without a filter that the
		// running list cannot apply, a run outside it still counts.
		...(search.group || titleContains
			? []
			: running.rows
					.filter((row) => !mappedIds.has(row.workItem.id))
					.map(runningRow)),
	];
	const rows = stuckText
		? allRows?.filter(
				(row) =>
					hasWords(row.title, stuckText) ||
					(row.group === "stuck" && hasWords(row.reason ?? "", stuckText)),
			)
		: allRows;
	const refetch = () =>
		Promise.all([
			query.refetch(),
			running.refetch(),
			viewer.data ? undefined : viewer.refetch(),
			...checks.map((check) => check.refetch()),
		]);
	return { query, viewer, running, rows, scoped, refetch };
}

/** A running task the Work map left out. */
function runningRow({ workItem, attempt }: RunningWorkRow): InProgressRow {
	return {
		id: workItem.id,
		title: workItem.title,
		group: "working",
		reason: null,
		executor:
			sessionHarness(
				attempt.metadata.agentHarness,
				attempt.externalSessionKey,
			) ?? attempt.executorType,
		since: attempt.heartbeatAt,
		actor: null,
	};
}

function GroupTable({
	group,
	rows,
	names,
}: {
	group: (typeof GROUPS)[number];
	rows: readonly InProgressRow[];
	names: ReturnType<typeof useWorkPrincipalNames>;
}) {
	const who = (actor: WorkMapActor | null): ReactNode => {
		if (!actor) return null;
		if (actor.type === "unassigned") return "Nobody yet";
		return names.get(`${actor.type}:${actor.id}`) ?? null;
	};
	return (
		<PageSection aria-labelledby={`in-progress-${group.id}`}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id={`in-progress-${group.id}`}>
						{group.title}{" "}
						<Badge variant={group.badge} className="tabular-nums">
							{rows.length}
						</Badge>
					</SectionTitle>
					<SectionDescription>{group.description}</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<Table scrollLabel={group.title} mobileLayout="stacked">
				<TableHeader>
					<TableRow>
						<TableHead>Task</TableHead>
						<TableHead>{group.id === "working" ? "Agent" : "Why"}</TableHead>
						<TableHead>
							{group.id === "working" ? "Last update" : "Since"}
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((row) => (
						<TableRow key={row.id}>
							<TableCell className="whitespace-normal">
								<div className="min-w-0">
									<Link variant="record" href={`/work/items/${row.id}`}>
										{row.title}
									</Link>
								</div>
							</TableCell>
							<TableCell
								className="whitespace-normal"
								label={group.id === "working" ? "Agent" : "Why"}
							>
								{group.id === "working" ? (
									(agentName(row.executor) ?? "An agent")
								) : (
									<>
										<Text as="span">{row.reason}</Text>
										{row.interactionId ? (
											<>
												{" "}
												<Link href={`/work/interactions/${row.interactionId}`}>
													Answer
												</Link>
											</>
										) : null}
										{group.id === "stuck" && who(row.actor) ? (
											<Text as="p" role="caption" tone="secondary">
												Next step: {who(row.actor)}
											</Text>
										) : null}
									</>
								)}
							</TableCell>
							<TableCell
								className="tabular-nums"
								label={group.id === "working" ? "Last update" : "Since"}
							>
								{row.since ? (
									<time dateTime={row.since}>{relativeTime(row.since)}</time>
								) : null}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
		</PageSection>
	);
}

const EMPTY_VIEW: Record<ProgressView, string> = {
	running: "Nothing is running",
	stuck: "Nothing is stuck",
	waiting: "No task waits for you",
	"not-started": "Nothing is waiting to start",
};

/** Work → In progress: what is moving, what waits and what is stuck. */
export function WorkInProgress({
	progress,
	show,
	onShowAll,
	toolbarLead,
}: {
	progress: ReturnType<typeof useInProgress>;
	/** Only the groups behind one count; without it every group. */
	show?: ProgressView;
	onShowAll: () => void;
	/** The Work page's segmented filter, first in the one toolbar. */
	toolbarLead?: ReactNode;
}) {
	const { query, running, scoped } = progress;
	const error = query.error ?? running.error;
	const groups = show
		? GROUPS.filter((group) => PROGRESS_VIEW_GROUPS[show].includes(group.id))
		: GROUPS;
	const rows = progress.rows?.filter((row) =>
		groups.some((group) => group.id === row.group),
	);
	const hidden = (progress.rows?.length ?? 0) - (rows?.length ?? 0);
	const names = useWorkPrincipalNames(query.data?.organizationId);
	return (
		<ListLayout filters={toolbarLead}>
			{!rows ? (
				error ? (
					<WorkReadFailure
						title="Work in progress could not be loaded"
						error={error}
						onRetry={() => Promise.all([query.refetch(), running.refetch()])}
						retrying={query.isFetching || running.fetching}
					/>
				) : (
					<WorkListSkeleton rows={6} label="Loading work in progress" />
				)
			) : rows.length === 0 ? (
				<WorkEmpty
					appearance="default"
					title={
						show
							? EMPTY_VIEW[show]
							: scoped
								? "No matching work in progress"
								: "Nothing is in progress"
					}
					description={
						scoped
							? show === "stuck"
								? "Try another title, reason, project or work group."
								: "Try another title, project or work group."
							: "Accepted work appears here while agents and people work on it."
					}
				/>
			) : (
				groups.map((group) => {
					const groupRows = rows.filter((row) => row.group === group.id);
					return groupRows.length ? (
						<GroupTable
							key={group.id}
							group={group}
							rows={groupRows}
							names={names}
						/>
					) : null;
				})
			)}
			{hidden > 0 ? (
				<Button
					variant="outline"
					className="justify-self-start"
					onClick={onShowAll}
				>
					Show all {rows ? rows.length + hidden : hidden} tasks in progress
				</Button>
			) : null}
			{query.data?.truncated ? (
				<Text tone="secondary">
					Showing the newest work only. Open Planned to see all of it.
				</Text>
			) : null}
		</ListLayout>
	);
}
