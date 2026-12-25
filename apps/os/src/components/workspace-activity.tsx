import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	Archive,
	ArrowCounterClockwise,
	ChatCircleText,
	Code,
	Eye,
	FilePlus,
	Files,
	Globe,
	ListChecks,
	PencilSimple,
	Plugs,
	SlidersHorizontal,
	TextAa,
} from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { type ComponentType, useEffect, useRef } from "react";
import {
	type WorkspaceActivityEntry,
	workspaceActivityEntries,
} from "./workspace-activity-entries";
import { WorkspaceAppTriggers } from "./workspace-app-triggers";
import { WorkspaceInspectionHistory } from "./workspace-inspection-history";
import { ListSkeleton } from "@/components/list-skeleton";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	canvasOutputsQueryOptions,
	workspaceCollaboratorsQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime, dayHeading, dayKey, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useTediNames } from "@/lib/use-tedi-names";

/** How many lines the list tries to show before it stops reading further back by itself. */
const ACTIVITY_FIRST_VIEW = 8;
/** The most pages read without the person asking for more. */
const ACTIVITY_AUTO_PAGES = 8;
const FIRST_PAGE_STALE_MS = 15_000;

/** Only file changes and agent actions are shown; chat steps stay in their conversation. */
const WORKSPACE_ACTIVITY_KINDS = ["output", "run"] as const;

const ACTIVITY_ICONS = {
	registeredSchedule: SlidersHorizontal,
	created: FilePlus,
	changed: PencilSimple,
	renamed: TextAa,
	archived: Archive,
	restored: ArrowCounterClockwise,
	details: SlidersHorizontal,
	read: Eye,
	listedFiles: Files,
	listedTasks: ListChecks,
	createdTask: ListChecks,
	readWeb: Globe,
	openedSite: Globe,
	showedView: ChatCircleText,
	readApp: Code,
	createdApp: Code,
	changedApp: Code,
	proposedAppChange: Code,
	listedSources: Plugs,
} satisfies Record<
	WorkspaceActivityEntry["deed"],
	ComponentType<{ size?: number }>
>;

/** Entries under the day they happened on, keeping their order. */
function groupActivityByDay(
	entries: readonly WorkspaceActivityEntry[],
	now: Date = new Date(),
): { day: string; label: string; entries: WorkspaceActivityEntry[] }[] {
	const days: {
		day: string;
		label: string;
		entries: WorkspaceActivityEntry[];
	}[] = [];
	for (const entry of entries) {
		const day = dayKey(entry.at);
		const last = days.at(-1);
		if (last?.day === day) last.entries.push(entry);
		else days.push({ day, label: dayHeading(entry.at, now), entries: [entry] });
	}
	return days;
}

/** The API filters each record and linked revision for the current viewer. */
export function WorkspaceActivity({ workspaceId }: { workspaceId: string }) {
	const queryClient = useQueryClient();
	const input = {
		workspaceId,
		kinds: [...WORKSPACE_ACTIVITY_KINDS],
		limit: 50,
	};
	const endpoint = osQuery.osWorkspaces.workspaces.activity;
	const historyOptions = endpoint.infiniteOptions({
		input: (before: string | undefined) =>
			before ? { ...input, before } : input,
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (page) => page.next ?? undefined,
	});
	const activity = useInfiniteQuery(historyOptions);
	const firstPage = activity.data?.pages[0];
	const latest = useQuery({
		...endpoint.queryOptions({ input }),
		enabled: firstPage !== undefined,
		initialData: firstPage,
		staleTime: FIRST_PAGE_STALE_MS,
		meta: LIVE_QUERY_META,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		retry: false,
	});
	const appliedPage = useRef(latest.data);
	useEffect(() => {
		const page = latest.data;
		if (!page || !latest.isFetchedAfterMount || page === appliedPage.current)
			return;
		// A cursor fetch commits its own snapshot of the pages. Wait for it before
		// adding new rows so the two results cannot overwrite each other.
		if (
			queryClient.getQueryState(historyOptions.queryKey)?.fetchStatus !== "idle"
		)
			return;
		appliedPage.current = page;
		queryClient.setQueryData(historyOptions.queryKey, (history) => {
			if (!history?.pages[0]) return undefined;
			const [head, ...older] = history.pages;
			const seen = new Set(
				history.pages.flatMap((entry) => entry.items.map((item) => item.id)),
			);
			const unseen = page.items.filter((item) => !seen.has(item.id));
			if (unseen.length === 0) return undefined;
			return {
				...history,
				pages: [{ ...head, items: [...unseen, ...head.items] }, ...older],
			};
		});
	}, [
		activity.fetchStatus,
		historyOptions.queryKey,
		latest.data,
		latest.isFetchedAfterMount,
		queryClient,
	]);
	const items = (activity.data?.pages ?? []).flatMap((page) => page.items);
	const tedis = useTediNames();
	// The workspace page already holds its file list and who is signed in.
	const files = useQuery({
		...canvasOutputsQueryOptions(workspaceId),
		staleTime: 60_000,
	});
	const viewer = useQuery({
		...workspacePresenceQueryOptions(workspaceId),
		staleTime: 60_000,
		retry: false,
	});
	const viewerId = viewer.data?.userId ?? null;
	// Names of the other people are one read, made only when one of them acted.
	const people = useQuery({
		...workspaceCollaboratorsQueryOptions(workspaceId),
		staleTime: 60_000,
		retry: false,
		enabled: items.some(
			(item) =>
				item.workspaceId === workspaceId &&
				item.actor.kind === "user" &&
				item.actor.id !== viewerId,
		),
	});
	const entries = workspaceActivityEntries(items, workspaceId, {
		viewerId,
		tedis,
		people: Object.fromEntries(
			(people.data?.collaborators ?? []).flatMap((person) => {
				const name = person.name ?? person.email;
				return name ? [[person.userId, name]] : [];
			}),
		),
		files: Object.fromEntries(
			(files.data?.items ?? []).map((file) => [file.id, file.title]),
		),
	});
	// Most recorded rows are chat steps, which this list leaves out, so a page
	// can hold nothing to show. Keep reading until there are lines to read.
	const pages = activity.data?.pages.length ?? 0;
	const { hasNextPage, isFetchingNextPage, fetchNextPage } = activity;
	const wanting =
		entries.length < ACTIVITY_FIRST_VIEW &&
		pages < ACTIVITY_AUTO_PAGES &&
		hasNextPage &&
		!isFetchingNextPage;
	useEffect(() => {
		if (wanting) void fetchNextPage();
	}, [wanting, pages, fetchNextPage]);
	const lookingBack = entries.length === 0 && (wanting || isFetchingNextPage);
	return (
		<div className="grid min-w-0 gap-2 px-4 py-3">
			<Text as="h3" role="label">
				What happened in this workspace
			</Text>
			<WorkspaceInspectionHistory workspaceId={workspaceId} />
			{activity.isError ? (
				<LoadError
					title="Could not load workspace activity"
					error={activity.error}
					onRetry={() => void activity.refetch()}
					retrying={activity.isFetching}
				/>
			) : activity.isPending || lookingBack ? (
				<ListSkeleton />
			) : entries.length === 0 ? (
				<Text role="label" tone="secondary">
					{activity.hasNextPage
						? "Nothing recent you can see. Load more to look further back."
						: "Nothing has been recorded here yet."}
				</Text>
			) : (
				<div className="grid gap-2" data-workspace-activity-list="">
					{groupActivityByDay(entries).map((group) => (
						<section
							aria-label={group.label}
							className="grid gap-1"
							key={group.day}
						>
							<Text as="h4" role="caption" tone="secondary">
								{group.label}
							</Text>
							<ol className="m-0 grid list-none p-0">
								{group.entries.map((entry) => (
									<ActivityLine
										entry={entry}
										workspaceId={workspaceId}
										key={entry.id}
									/>
								))}
							</ol>
						</section>
					))}
				</div>
			)}
			{activity.hasNextPage && (
				<Button
					variant="secondary"
					loading={activity.isFetchingNextPage}
					onClick={() => void activity.fetchNextPage()}
				>
					Load more
				</Button>
			)}
			{activity.isSuccess ? (
				<Text as="p" className="m-0" role="caption" tone="secondary">
					Some activity can be missing: only recorded changes to files you can
					open are listed. Chat messages stay in their conversation.
				</Text>
			) : null}
		</div>
	);
}

function ActivityLine({
	entry,
	workspaceId,
}: {
	entry: WorkspaceActivityEntry;
	workspaceId: string;
}) {
	const Icon = ACTIVITY_ICONS[entry.deed];
	const title = entry.file ? sanitizeUntrustedText(entry.file.title) : null;
	return (
		<li
			className="flex min-w-0 items-start gap-2 border-b border-kumo-hairline py-2 last:border-b-0"
			data-activity-deed={entry.deed}
		>
			<IconFrame aria-hidden appearance="fill" className="mt-0.5" size="sm">
				<Icon size={14} />
			</IconFrame>
			<div className="grid min-w-0 flex-1 gap-0.5">
				<Text as="p" className="m-0 wrap-anywhere" role="label">
					{sanitizeUntrustedText(entry.lead)}
					{entry.file ? " " : ""}
					{entry.file?.href ? (
						<Link href={entry.file.href}>{title}</Link>
					) : (
						title
					)}
					{entry.tail}
				</Text>
				{entry.automaticRun ? (
					<WorkspaceAppTriggers
						workspaceId={workspaceId}
						gadgetId={entry.automaticRun.gadgetId}
						triggerId={entry.automaticRun.triggerId}
					/>
				) : null}
				<Text as="span" role="caption" tone="secondary">
					<time dateTime={entry.at} title={absoluteTime(entry.at)}>
						{relativeTime(entry.at)}
					</time>
				</Text>
			</div>
		</li>
	);
}
