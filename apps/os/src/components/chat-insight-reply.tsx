import { useInfiniteQuery } from "@tanstack/react-query";
import { defaultParseSearch } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import {
	WORK_INSIGHT_METRICS,
	type WorkActivityEvent,
} from "@tedix/api-contract/schemas/work-activity";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { workHomeSearch, workHref } from "@/lib/work-home-search";
import { insightWindow } from "@/lib/work-insight-window";
import { Link } from "./kumo/link";

function datedReport(href: string) {
	const url = URL.parse(href, window.location.origin);
	if (
		!url ||
		url.origin !== window.location.origin ||
		url.pathname !== "/work" ||
		url.username ||
		url.password ||
		url.hash
	)
		return null;
	const search = workHomeSearch(defaultParseSearch(url.search));
	if (
		search.tab !== "insights" ||
		search.period !== "custom" ||
		!search.from ||
		!search.until ||
		!(search.project || search.goal || search.actor)
	)
		return null;
	// Never broaden a malformed scope by silently dropping a filter.
	for (const key of url.searchParams.keys()) {
		if (
			![
				"tab",
				"period",
				"from",
				"until",
				"project",
				"goal",
				"actor",
				"metric",
			].includes(key) ||
			!Object.hasOwn(search, key) ||
			url.searchParams.getAll(key).length !== 1
		)
			return null;
	}
	if (search.metric && !Object.hasOwn(WORK_INSIGHT_METRICS, search.metric))
		return null;
	const range = insightWindow(search, 0);
	if (
		!range ||
		range.from.slice(0, 10) !== search.from ||
		new Date(Date.parse(range.until) - 1).toISOString().slice(0, 10) !==
			search.until
	)
		return null;
	return {
		href: url.pathname + url.search,
		scope: workHref({ ...search, metric: undefined }),
		search,
		range,
	};
}

type Report = NonNullable<ReturnType<typeof datedReport>>;

const TASK_LINKS = 3;

/** The newest event of each task, for the first three tasks. */
function newestTasks(pages: { events: WorkActivityEvent[] }[]) {
	const tasks = new Map<string, WorkActivityEvent>();
	for (const event of pages.flatMap((page) => page.events))
		if (!tasks.has(event.workItemId)) tasks.set(event.workItemId, event);
	return [...tasks.values()].slice(0, TASK_LINKS);
}

function InsightPreview({ report }: { report: Report }) {
	const { search, range } = report;
	const query = useInfiniteQuery({
		...osQuery.workItems.listActivity.infiniteOptions({
			input: (cursor: { at: string; id: string } | undefined) => ({
				projectId: search.project,
				objectiveId: search.goal,
				insights: { ...range, actorId: search.actor },
				// Twenty events usually name three tasks; one busy task can fill them.
				limit: cursor ? 300 : 20,
				cursor,
			}),
			initialPageParam: undefined as { at: string; id: string } | undefined,
			getNextPageParam: (page, pages) =>
				newestTasks(pages).length < TASK_LINKS
					? (page.nextCursor ?? undefined)
					: undefined,
		}),
		meta: LIVE_QUERY_META,
		retry: false,
	});
	const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } =
		query;
	useEffect(() => {
		if (hasNextPage && !isFetching && !isFetchNextPageError)
			void fetchNextPage();
	}, [fetchNextPage, hasNextPage, isFetching, isFetchNextPageError]);
	const data = query.data?.pages[0];
	const confirmed =
		data?.insightReportUrl && datedReport(data.insightReportUrl);
	// A link may name the actor; the report comes back with the resolved ID.
	const requested =
		confirmed && search.actor && confirmed.search.actor
			? workHref({
					...search,
					metric: undefined,
					actor: confirmed.search.actor,
				})
			: report.scope;
	const cards =
		(!query.isError || isFetchNextPageError) &&
		confirmed &&
		confirmed.scope === requested
			? data?.insightCards
			: undefined;
	const max = Math.max(1, ...(cards ?? []).map((card) => card.count));
	return (
		<figure
			aria-label="Work Insights"
			className="mt-2 grid min-w-0 max-w-sm gap-2 rounded-lg border border-kumo-line p-3 type-tedix-caption"
		>
			<figcaption>
				<Link href={report.href}>Open Work Insights</Link> · {search.from}
				{search.until !== search.from && ` – ${search.until}`} UTC
				{cards?.length && data?.insightCountsScope ? (
					<p>{data.insightCountsScope}</p>
				) : null}
			</figcaption>
			{cards?.length ? (
				<>
					<ul aria-label="Event counts" className="grid gap-1">
						{cards.map((card) => (
							<li
								key={card.eventType}
								className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2"
							>
								<span>{card.label}</span>
								<span className="tabular-nums">{card.count}</span>
								<span
									aria-hidden
									className="col-span-2 h-1 rounded bg-kumo-tint"
								>
									<span
										className="block h-full rounded bg-kumo-brand"
										style={{ width: `${(100 * card.count) / max}%` }}
									/>
								</span>
							</li>
						))}
					</ul>
					{newestTasks(query.data?.pages ?? []).map((event) => {
						const url = event.workItemUrl && URL.parse(event.workItemUrl);
						return url &&
							url.origin === window.location.origin &&
							url.pathname === `/work/items/${event.workItemId}` ? (
							<Link
								key={event.workItemId}
								className="[overflow-wrap:anywhere]"
								href={url.pathname}
							>
								{event.workItemTitle}
							</Link>
						) : null;
					})}
				</>
			) : (
				<p role="status">
					{query.isPending ? "Reading Work history…" : "Insights unavailable."}
				</p>
			)}
		</figure>
	);
}

/** Inspect only the links the reply actually rendered, never URLs quoted in code. */
export function ChatInsightReply({ children }: { children: ReactNode }) {
	const [report, setReport] = useState<Report | null>(null);
	const findReport = useCallback((element: HTMLDivElement | null) => {
		if (!element) return;
		for (const anchor of element.querySelectorAll<HTMLAnchorElement>(
			"a[href]",
		)) {
			const target = datedReport(anchor.href);
			if (target) {
				setReport(target);
				break;
			}
		}
	}, []);
	return (
		<>
			<div ref={findReport}>{children}</div>
			{report && <InsightPreview report={report} />}
		</>
	);
}
