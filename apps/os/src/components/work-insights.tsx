import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState, useEffect, useRef } from "react";
import { osQuery } from "@/lib/os-query-options";
import { goalListQueryOptions } from "@/lib/query-options/work";
import { absoluteTime } from "@/lib/time";
import { useWorkChangeTime } from "@/lib/use-work-change-time";
import { insightWindow } from "@/lib/work-insight-window";
import type { WorkHomeSearch } from "@/lib/work-home-search";
import { WorkViewControls } from "./work-view-controls";
import { Button } from "./kumo/button";
import { Empty } from "./kumo/empty";
import { Input } from "./kumo/input";
import { Link } from "./kumo/link";
import {
	Select,
	SelectTrigger,
	SelectValue,
	SelectContent,
	SelectItem,
} from "./kumo/select";
import { WorkReadFailure } from "./work-surface-primitives";

import { WORK_INSIGHT_METRICS as metrics } from "@tedix/api-contract/schemas/work-activity";
import { useInsightDevice } from "./work-insight-watch";
const periods = {
	visit: "Since last visit",
	today: "Today",
	yesterday: "Yesterday",
	"24h": "Last 24 hours",
	"7d": "Last 7 days",
	"30d": "Last 30 days",
	custom: "Custom dates",
};

function Picker({
	name,
	options,
	value,
	change,
}: {
	name: string;
	options: Record<string, string>;
	value: string;
	change: (next: string) => void;
}) {
	return (
		<Select
			value={value}
			items={options}
			onValueChange={(v) => {
				if (v) change(v);
			}}
		>
			<SelectTrigger className="w-full sm:w-48" aria-label={name}>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{Object.entries(options).map(([v, label]) => (
					<SelectItem key={v} value={v}>
						{label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

/** Typing passes through valid but wrong dates (year 0002), so a typed date
 * applies on Enter or when leaving the field. A calendar pick applies at once. */
function DateField({
	label,
	value,
	change,
}: {
	label: string;
	value: string;
	change: (next: string) => void;
}) {
	const [draft, setDraft] = useState(value);
	const [applied, setApplied] = useState(value);
	const typing = useRef(false);
	if (applied !== value) {
		setApplied(value);
		setDraft(value);
	}
	const apply = (next: string) => {
		typing.current = false;
		if (next !== value) change(next);
	};
	return (
		<label>
			{label}
			<Input
				type="date"
				value={draft}
				onPointerDown={() => {
					typing.current = false;
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter") apply(e.currentTarget.value);
					// Space opens the calendar; it does not edit the date.
					else if (e.key !== " ") typing.current = true;
				}}
				onChange={(e) => {
					setDraft(e.target.value);
					if (!typing.current) apply(e.target.value);
				}}
				onBlur={(e) => apply(e.currentTarget.value)}
			/>
		</label>
	);
}

export function WorkInsights({
	search,
	navigate,
}: {
	search: WorkHomeSearch;
	navigate: (s: WorkHomeSearch) => void;
}) {
	const now = useWorkChangeTime(60_000);
	const { key, followed, follow } = useInsightDevice();
	const [visit, setVisit] = useState<{ key: string; at: number }>();
	useEffect(() => {
		if (!key) return;
		try {
			const at = Number(localStorage.getItem(key));
			setVisit({ key, at });
		} catch {
			setVisit(undefined);
		}
	}, [key]);
	const range = insightWindow(
		search,
		now,
		visit?.key === key ? visit?.at : undefined,
	);
	const projects = useQuery(
		osQuery.projects.getPortfolio.queryOptions({ input: {} }),
	);
	const goals = useInfiniteQuery(goalListQueryOptions());
	const scope = { projectId: search.project, objectiveId: search.goal };
	const update = (patch: Partial<WorkHomeSearch>) =>
		navigate({ ...search, ...patch });
	const requested = Object.hasOwn(metrics, search.metric ?? "")
		? (search.metric as keyof typeof metrics)
		: undefined;
	const insights = range ? { ...range, actorId: search.actor } : undefined;
	// A Work change only moves the time range, so the last report stays on screen
	// while the next one loads. A different view never shows another view's counts.
	const view = JSON.stringify([
		search.period,
		search.from,
		search.until,
		search.project,
		search.goal,
		search.actor,
	]);
	const query = useQuery({
		...osQuery.workItems.listActivity.queryOptions({
			input: { ...scope, insights, eventTypes: Object.keys(metrics), limit: 1 },
		}),
		enabled: !!range,
		retry: false,
		meta: { view },
		placeholderData: (last, from) =>
			from?.meta?.view === view ? last : undefined,
	});
	const rows = query.data?.insights;
	const loaded = !!rows && !query.isPlaceholderData;
	useEffect(() => {
		if (!loaded || !key || visit?.key !== key) return;
		try {
			localStorage.setItem(key, String(now));
		} catch {
			/* Storage is optional. */
		}
	}, [key, visit, loaded, now]);
	const totals = Object.entries(metrics).map(([type, label]) => {
		const buckets = Array<number>(12).fill(0);
		for (const row of rows ?? [])
			if (row.eventType === type) buckets[row.bucket] = row.count;
		return {
			type,
			label,
			buckets,
			count:
				query.data?.insightTotals?.find((row) => row.eventType === type)
					?.count ?? 0,
		};
	});
	const metric =
		requested ?? totals.find((t) => t.count)?.type ?? "work.went_live";
	const selected = totals.find((t) => t.type === metric)!;
	const watching =
		followed?.metric === metric &&
		followed.project === search.project &&
		followed.goal === search.goal &&
		followed.actor === search.actor;
	const evidenceView = view + metric;
	const evidence = useQuery({
		...osQuery.workItems.listActivity.queryOptions({
			input: { ...scope, insights, eventTypes: [metric], limit: 6 },
		}),
		enabled: !!range && selected.count > 0,
		retry: false,
		meta: { view: evidenceView },
		placeholderData: (last, from) =>
			from?.meta?.view === evidenceView ? last : undefined,
	});
	const max = Math.max(1, ...selected.buckets);
	const projectOptions: Record<string, string> = { all: "All projects" };
	if (search.project) projectOptions[search.project] = search.project;
	for (const { project } of projects.data?.data ?? [])
		projectOptions[project.id] = project.name;
	const goalOptions: Record<string, string> = { all: "All goals" };
	if (search.goal) goalOptions[search.goal] = search.goal;
	for (const g of goals.data?.pages.flatMap((p) => p.data) ?? [])
		goalOptions[g.id] = g.title;
	if (goals.hasNextPage) goalOptions.more = "Load more goals";
	return (
		<section aria-label="Work insights" className="grid w-full min-w-0 gap-4">
			<div className="flex flex-wrap items-center gap-2">
				<Picker
					name="Period"
					value={search.period ?? "24h"}
					options={periods}
					change={(v) => update({ period: v as WorkHomeSearch["period"] })}
				/>
				<Picker
					name="Project"
					options={projectOptions}
					value={search.project ?? "all"}
					change={(v) => update({ project: v === "all" ? undefined : v })}
				/>
				<Picker
					name="Goal"
					options={goalOptions}
					value={search.goal ?? "all"}
					change={(v) =>
						v === "more"
							? void goals.fetchNextPage()
							: update({ goal: v === "all" ? undefined : v })
					}
				/>
				<WorkViewControls search={search} navigate={navigate} />
				{key && (
					<Button
						variant="outline"
						aria-pressed={watching}
						title="Keep the last 24 hours of this number in view across Work on this device"
						onClick={() =>
							follow(
								watching
									? undefined
									: {
											tab: "insights",
											metric,
											project: search.project,
											goal: search.goal,
											actor: search.actor,
											period: "24h",
										},
							)
						}
					>
						{watching
							? "Stop following"
							: followed
								? "Follow this number instead"
								: "Follow this number"}
					</Button>
				)}
			</div>
			{search.period === "custom" && (
				<div className="flex flex-wrap gap-2">
					<DateField
						label="From (UTC)"
						value={search.from ?? ""}
						change={(v) => update({ from: v })}
					/>
					<DateField
						label="Through (UTC)"
						value={search.until ?? ""}
						change={(v) => update({ until: v })}
					/>
				</div>
			)}
			{search.actor && (
				<Button variant="outline" onClick={() => update({ actor: undefined })}>
					Show everyone again
				</Button>
			)}
			{!range ? (
				<p>
					{search.period === "visit"
						? "You have not opened Insights on this device recently. Choose another period first; “Since last visit” works when you come back within 32 days."
						: "Choose a start and an end date, up to 32 days apart."}
				</p>
			) : query.isError ? (
				<WorkReadFailure
					title="Insights unavailable"
					error={query.error}
					onRetry={() => query.refetch()}
				/>
			) : query.isPending ? (
				<p role="status">Loading what happened in Work…</p>
			) : !rows || !query.data?.insightTotals ? (
				<div role="alert">
					<Empty title="Insights are not available here yet." />
				</div>
			) : (
				<>
					<div>
						<h2 className="type-tedix-section">
							{totals.every((t) => !t.count)
								? "Nothing happened in this period."
								: totals
										.filter((t) => t.count)
										.slice(0, 3)
										.map(
											(t) =>
												({
													"work.went_live":
														t.count === 1
															? "One change was released."
															: t.count + " changes were released.",
													"work.landed":
														t.count === 1
															? "One change was saved."
															: t.count + " changes were saved.",
													"work.completed":
														t.count === 1
															? "One task closed."
															: t.count + " tasks closed.",
													"attempt.started":
														t.count === 1
															? "One run started."
															: t.count + " runs started.",
													"work.review_failed":
														t.count === 1
															? "One review failed."
															: t.count + " reviews failed.",
													"work.reopened":
														t.count === 1
															? "One task reopened."
															: t.count + " tasks reopened.",
												})[t.type],
										)
										.join(" ")}
						</h2>
						<p className="type-tedix-caption text-kumo-subtle">
							{absoluteTime(range.from)} – {absoluteTime(range.until)} · The
							numbers cover the Work you can see. A task can be counted more
							than once.
						</p>
					</div>
					<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
						{totals.map((t) => (
							<Button
								key={t.type}
								variant={metric === t.type ? "default" : "outline"}
								aria-pressed={metric === t.type}
								className="h-auto min-w-0 flex-col items-start gap-1 p-3"
								onClick={() => update({ metric: t.type })}
							>
								<span className="type-tedix-metric tabular-nums">
									{t.count}
								</span>
								<span className="type-tedix-caption whitespace-normal">
									{t.label}
								</span>
							</Button>
						))}
					</div>
					<div className="rounded-xl border border-kumo-line p-4">
						<h3 className="type-tedix-label">{selected.label}</h3>
						{selected.count === 0 ? (
							<p className="text-kumo-subtle">
								Nothing to show for this number. Choose another one above.
							</p>
						) : (
							<>
								<div
									className="mt-4 flex h-36 items-end gap-1 border-b border-kumo-line"
									role="list"
									aria-label="Count in twelve equal parts of the period"
								>
									{selected.buckets.map((n, i) => {
										const time = absoluteTime(
											new Date(
												Date.parse(range.from) +
													((Date.parse(range.until) - Date.parse(range.from)) *
														i) /
														12,
											).toISOString(),
										);
										return (
											<div
												key={time + i}
												role="listitem"
												className="flex h-full min-w-0 flex-1 flex-col justify-end text-center"
												title={time + " · " + n}
											>
												<span className="sr-only">From {time} </span>
												<span className="type-tedix-caption tabular-nums">
													{n}
												</span>
												<div
													className="rounded-t bg-kumo-brand"
													style={{ height: (n / max) * 80 + "%" }}
												/>
											</div>
										);
									})}
								</div>
								<div className="flex justify-between type-tedix-caption text-kumo-subtle">
									<span>{absoluteTime(range.from)}</span>
									<span>{absoluteTime(range.until)}</span>
								</div>
								<details className="mt-4">
									<summary className="cursor-pointer">
										Show the latest tasks behind this number
									</summary>
									{evidence.isError ? (
										<WorkReadFailure
											title="Could not load these tasks"
											error={evidence.error}
											onRetry={() => evidence.refetch()}
										/>
									) : (
										evidence.data?.events.map((event) => (
											<div
												key={event.id}
												className="flex flex-wrap items-center justify-between gap-2 border-b border-kumo-line py-2"
											>
												<Link href={`/work/items/${event.workItemId}`}>
													{event.workItemTitle}
												</Link>
												<span className="type-tedix-caption">
													{absoluteTime(event.createdAt)}
												</span>
												{event.authorId && !search.actor && (
													<Button
														variant="ghost"
														onClick={() =>
															update({ actor: event.authorId ?? undefined })
														}
													>
														Show only{" "}
														{event.agentHarness ?? "this person or agent"}
													</Button>
												)}
											</div>
										))
									)}
								</details>
							</>
						)}
					</div>
				</>
			)}
		</section>
	);
}
