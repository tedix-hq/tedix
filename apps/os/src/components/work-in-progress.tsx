import { useQueries, useQuery } from "@tanstack/react-query";
import type {
	WorkMap,
	WorkMapActor,
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import type { WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import type { ReactNode } from "react";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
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
import { workExecutorLabel } from "@/components/work-dispatch-app";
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
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { relativeTime } from "@/lib/time";
import { WorkRoleApp } from "./work-role-app";

/** Work stops counting as moving after this many quiet hours. */
export const STALLED_AFTER_HOURS = 12;
/** In progress is a glance surface: refresh while it is open. */
const REFRESH_MS = 15_000;
/** Readiness reads every queued task, so it refreshes less often. */
const READINESS_REFRESH_MS = 60_000;

export type InProgressGroup =
	| "working"
	| "waiting"
	| "ready"
	| "queued"
	| "stuck";

/**
 * Whether queued Work can start, from the readiness check runners make. A
 * null reason means the check could not be read; a missing entry, that it is
 * still loading.
 */
export type QueuedReadiness = ReadonlyMap<
	string,
	{ ready: boolean; reason: string | null }
>;

export type InProgressRow = {
	id: string;
	title: string;
	group: InProgressGroup;
	/** One plain sentence: why it is in this group. */
	reason: string | null;
	executor: string | null;
	since: string | null;
	actor: WorkMapActor | null;
	interactionId?: string;
};

const RUNNING = new Set(["running", "retrying"]);
const STUCK = new Set(["held", "stalled", "conflict"]);

const GROUPS: readonly {
	id: InProgressGroup;
	title: string;
	description: string;
	badge: BadgeVariant;
}[] = [
	{
		id: "working",
		title: "Working",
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

function isViewer(actor: WorkMapActor, viewerId: string | undefined) {
	return Boolean(viewerId) && actor.type === "user" && actor.id === viewerId;
}

function agentName(executor: string | null) {
	if (!executor || executor === "human") return null;
	if (executor === "t3" || executor === "any-local") return "Local agent";
	return workExecutorLabel(executor as WorkExecutor);
}

/** Why queued work has not started, in plain words. */
function queuedReason(item: WorkMapItem, blocked: WorkMapSignal | undefined) {
	if (blocked) return blocked.reason;
	if (item.attemptState === "queued") return "Waiting for a free agent.";
	const agent = agentName(item.executor);
	if (agent) return `Waiting for ${agent} to pick it up.`;
	if (item.executor === "human") return "Waiting for a person to start it.";
	return "Nobody is assigned to do it yet.";
}

/**
 * Sorts accepted Work into Working, Waiting for you, Queued and Stuck. Proposed
 * work is left to Needs you. A stuck reason wins over a running Attempt: an
 * agent that stopped reporting is not working.
 */
function inProgressRows(
	map: Pick<WorkMap, "items">,
	viewerId: string | undefined,
	readiness?: QueuedReadiness,
): InProgressRow[] {
	return map.items
		.filter((item) => item.disposition === "accepted")
		.map((item): InProgressRow => {
			const base = {
				id: item.id,
				title: item.title,
				executor: item.executor,
			};
			const mine = item.signals.find(
				(signal) =>
					signal.kind === "waiting_on_person" &&
					isViewer(signal.actor, viewerId),
			);
			if (mine)
				return {
					...base,
					group: "waiting",
					reason: mine.reason,
					since: mine.since,
					actor: mine.actor,
					interactionId: mine.interactionId,
				};
			const stuck =
				item.signals.find((signal) => STUCK.has(signal.kind)) ??
				item.signals.find((signal) => signal.kind === "waiting_on_person");
			if (stuck)
				return {
					...base,
					group: "stuck",
					reason: stuck.reason,
					since: stuck.since,
					actor: stuck.actor,
					interactionId: stuck.interactionId,
				};
			if (item.attemptState && RUNNING.has(item.attemptState))
				return {
					...base,
					group: "working",
					reason: null,
					since: item.lastEventAt,
					actor: null,
				};
			const blocked = item.signals.find((signal) => signal.kind === "blocked");
			const check = readiness?.get(item.id);
			// Only Work readiness passes counts as ready to start.
			return {
				...base,
				group: check?.ready ? "ready" : "queued",
				reason: check?.ready
					? queuedReason(item, undefined)
					: (check?.reason ??
						(readiness && !check
							? "Checking whether it can start."
							: queuedReason(item, blocked))),
				since: item.lastEventAt,
				actor: blocked?.actor ?? null,
			};
		});
}

/** "6 agents working · 2 ready to start · 11 tasks in progress · 9 need you" */
export function inProgressHeadline(
	rows: readonly InProgressRow[],
	needsYou: number | null,
): string {
	const working = rows.filter((row) => row.group === "working").length;
	const ready = rows.filter((row) => row.group === "ready").length;
	const parts = [
		`${working} ${working === 1 ? "agent" : "agents"} working`,
		`${ready} ready to start`,
		`${rows.length} ${rows.length === 1 ? "task" : "tasks"} in progress`,
	];
	if (needsYou !== null) parts.push(`${needsYou} need you`);
	return parts.join(" · ");
}

export function useInProgress(search: WorkHomeSearch = {}) {
	const titleContains = workTitleFilter(search.q);
	const scoped = Boolean(search.group || titleContains || search.project);
	const query = useQuery({
		...workMapQueryOptions(STALLED_AFTER_HOURS, {
			...workGroupScopeFilters(search.group),
			...(titleContains ? { titleContains } : {}),
			...(search.project ? { projectId: search.project } : {}),
		}),
		refetchInterval: REFRESH_MS,
		refetchIntervalInBackground: false,
	});
	const viewer = useQuery(userProfileQueryOptions());
	const queuedIds = query.data
		? inProgressRows(query.data, viewer.data?.id)
				.filter((row) => row.group === "queued")
				.map((row) => row.id)
				.sort()
		: [];
	const chunks: string[][] = [];
	for (let start = 0; start < queuedIds.length; start += 50)
		chunks.push(queuedIds.slice(start, start + 50));
	const checks = useQueries({
		queries: chunks.map((ids) => ({
			...workItemsReadinessQueryOptions(ids),
			refetchInterval: READINESS_REFRESH_MS,
			refetchIntervalInBackground: false,
		})),
	});
	// A failed check falls back to the Work map's own reason, never to "ready".
	const readiness = new Map<
		string,
		{ ready: boolean; reason: string | null }
	>();
	checks.forEach((check, index) => {
		if (!check.data && !check.isError) return;
		for (const id of chunks[index] ?? [])
			readiness.set(id, { ready: false, reason: null });
		for (const { workItem, readiness: value } of check.data?.data ?? [])
			readiness.set(workItem.id, {
				ready: value.ready,
				reason: value.ready ? null : (value.reasons[0]?.detail ?? null),
			});
	});
	const rows = query.data
		? inProgressRows(query.data, viewer.data?.id, readiness)
		: undefined;
	return { query, rows, scoped };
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

/** Work → In progress: what is moving, what waits and what is stuck. */
export function WorkInProgress({
	progress,
	toolbarLead,
}: {
	progress: ReturnType<typeof useInProgress>;
	/** The Work page's segmented filter, first in the one toolbar. */
	toolbarLead?: ReactNode;
}) {
	const { query, rows, scoped } = progress;
	const names = useWorkPrincipalNames(query.data?.organizationId);
	return (
		<ListLayout filters={toolbarLead}>
			{!rows ? (
				query.isError ? (
					<WorkReadFailure
						title="Work in progress could not be loaded"
						error={query.error}
						onRetry={() => query.refetch()}
						retrying={query.isFetching}
					/>
				) : (
					<WorkListSkeleton rows={6} label="Loading work in progress" />
				)
			) : rows.length === 0 ? (
				<WorkEmpty
					appearance="default"
					title={
						scoped ? "No matching work in progress" : "Nothing is in progress"
					}
					description={
						scoped
							? "Try another title or work group."
							: "Accepted work appears here while agents and people work on it."
					}
				/>
			) : (
				GROUPS.map((group) => {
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
			{query.data?.truncated ? (
				<Text tone="secondary">
					Showing the newest work only. Open Planned to see all of it.
				</Text>
			) : null}
			{scoped ? null : (
				<PageSection aria-labelledby="in-progress-updates">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle id="in-progress-updates">
								Latest updates
							</SectionTitle>
							<SectionDescription>
								What agents and people reported, newest first.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<WorkRoleApp role="feed" />
				</PageSection>
			)}
		</ListLayout>
	);
}
