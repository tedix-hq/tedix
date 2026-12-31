import { germanCopy, isGermanOsLocale } from "@/shared/os-copy-de";
import { LoadError } from "@/components/kumo/alert";
import { WorkCreditStop } from "./work-credit-stop";
import { ArrowClockwise } from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/kumo/button";
import { cn } from "@/components/kumo/cn";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import {
	NEEDS_YOU_TYPES,
	type ProgressView,
	workHref,
	type WorkHomeSearch,
	workTitleFilter,
} from "@/lib/work-home-search";
import {
	NEEDS_YOU_LABELS,
	TYPE_LABELS,
	type useNeedsYouList,
} from "./use-needs-you-list";
import type { useInProgress } from "./work-in-progress";
import { progressViewRows } from "./work-in-progress-rows";
import { WorkProjectFilter } from "./work-item-filter-controls";

/** Bar order, left to right, with the color that stands for each count. */
const SEGMENTS: readonly {
	view: ProgressView;
	label: string;
	color: string;
}[] = [
	{
		view: "running",
		get label() {
			return germanCopy("Running", "Läuft");
		},
		color: "bg-kumo-success",
	},
	{
		view: "stuck",
		get label() {
			return germanCopy("Stuck", "Steckt fest");
		},
		color: "bg-kumo-danger",
	},
	{
		view: "waiting",
		get label() {
			return germanCopy("Waiting for you", "Wartet auf dich");
		},
		color: "bg-kumo-warning",
	},
	{
		view: "not-started",
		get label() {
			return germanCopy("Not started", "Nicht begonnen");
		},
		color: "bg-kumo-interact",
	},
];

/** `undefined` while the count loads, `null` when it could not be read. */
type Count = { value: number; more: boolean } | null | undefined;

function countText(count: NonNullable<Count>) {
	return `${formatCount(count.value)}${count.more ? "+" : ""}`;
}

function Dot({ color }: { color: string }) {
	return (
		<span aria-hidden className={cn("size-2 shrink-0 rounded-full", color)} />
	);
}

function CountLink({
	label,
	detail,
	count,
	color,
	href,
	current,
}: {
	label: string;
	detail: string;
	count: Count;
	color?: string;
	href: string;
	current: boolean;
}) {
	return (
		<Link
			variant="collection"
			href={href}
			aria-current={current ? "true" : undefined}
			className="min-w-0 items-start px-2 py-1.5 aria-[current=true]:bg-kumo-fill sm:px-3"
		>
			<span className="grid min-w-0 gap-0.5">
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="flex min-w-0 items-center gap-1.5"
				>
					{color ? <Dot color={color} /> : null}
					{label}
				</Text>
				{count === undefined ? (
					<>
						<Skeleton aria-hidden className="h-7 w-10" />
						<span className="sr-only">
							{germanCopy("Loading", "Wird geladen")}
						</span>
					</>
				) : count === null ? (
					<Text as="span" role="label" weight="medium" className="py-1">
						{germanCopy("Unavailable", "Nicht verfügbar")}
					</Text>
				) : (
					<Text as="span" role="metric" className="tabular-nums">
						{countText(count)}
					</Text>
				)}
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="max-sm:sr-only"
				>
					{detail}
				</Text>
			</span>
		</Link>
	);
}

/**
 * What is running, what is stuck and what needs you, above the Work tabs. The
 * counts come from the same reads as the Accepted and Needs you lists they
 * open.
 */
export function WorkRightNow({
	progress,
	needsYou,
	search,
	navigate,
}: {
	progress: ReturnType<typeof useInProgress>;
	needsYou: ReturnType<typeof useNeedsYouList>;
	search: WorkHomeSearch;
	navigate: (search: WorkHomeSearch) => void;
}) {
	useOsFormattingPreferences();
	const [refreshing, setRefreshing] = useState(false);
	const { query, viewer, running } = progress;
	// Until the reader is known, work waiting for them would count as stuck.
	const rows = viewer.data ? progress.rows : undefined;
	const failed = !rows && (query.isError || viewer.isError || running.error);
	const truncated = query.data?.truncated === true;
	const scheduled = rows?.filter((row) => row.scheduled).length ?? 0;
	const unknownSchedule = rows?.some(
		(row) => row.group === "queued" && row.scheduled === undefined,
	);
	const count = (view: ProgressView): Count =>
		rows
			? {
					value: progressViewRows(rows, view).length,
					// Running is counted from its own list, not the newest tasks.
					more: view === "running" ? running.more : truncated,
				}
			: failed
				? null
				: undefined;
	const needsYouPartial = needsYou.failed || needsYou.partial;
	const needsYouCount: Count =
		needsYouPartial && !needsYou.total
			? null
			: needsYouPartial || (needsYou.ready && !needsYou.settling)
				? { value: needsYou.total, more: needsYou.more || needsYouPartial }
				: undefined;
	const needsYouDetail =
		// Kinds load one by one, so the split waits for the whole count.
		// Proposals are named, but the number leaves them out: nobody is waiting.
		NEEDS_YOU_TYPES.filter((type) => needsYouCount && needsYou.counts[type] > 0)
			.map((type) => {
				const count = needsYou.counts[type];
				const typeLabel =
					count === 1 ? TYPE_LABELS[type] : NEEDS_YOU_LABELS[type];
				const label =
					type === "proposed"
						? count === 1
							? germanCopy("proposal can wait", "Vorschlag kann warten")
							: germanCopy("proposals can wait", "Vorschläge können warten")
						: isGermanOsLocale()
							? typeLabel
							: typeLabel.toLowerCase();
				return `${formatCount(count)} ${label}`;
			})
			.join(" · ") ||
		germanCopy(
			"Decisions, approvals and questions",
			"Entscheidungen, Freigaben und Fragen",
		);

	const scope: WorkHomeSearch = {
		...(search.group ? { group: search.group } : {}),
		...(search.q ? { q: search.q } : {}),
		...(search.project ? { project: search.project } : {}),
	};
	const progressHref = (show?: ProgressView) =>
		workHref({ tab: "in-progress", ...(show ? { show } : {}), ...scope });
	const showing = (view: ProgressView) =>
		search.tab === "in-progress" && search.show === view;
	// The Overview tab has no group or title filter to show what narrows it.
	const narrowedBy = [
		search.group && "work group",
		workTitleFilter(search.q) && `title “${workTitleFilter(search.q)}”`,
	].filter(Boolean);

	const notes: ReactNode[] = [];
	if (rows && (query.isError || running.error))
		notes.push(
			germanCopy(
				"Tasks could not be refreshed. These counts may be old.",
				"Aufgaben konnten nicht aktualisiert werden. Die Zahlen sind möglicherweise veraltet.",
			),
		);
	if (rows && truncated)
		notes.push(
			germanCopy(
				"Only the newest tasks are counted, so there may be more.",
				"Nur die neuesten Aufgaben werden gezählt. Es können weitere vorhanden sein.",
			),
		);
	if (needsYouPartial)
		notes.push(
			germanCopy(
				"Some requests could not be read, so more may need you.",
				"Einige Anfragen konnten nicht gelesen werden. Möglicherweise warten weitere auf dich.",
			),
		);

	const refresh = async () => {
		setRefreshing(true);
		try {
			await Promise.all([progress.refetch(), needsYou.retry()]);
		} finally {
			setRefreshing(false);
		}
	};

	return (
		<Surface
			tier="panel"
			role="region"
			aria-label={germanCopy("Right now", "Gerade jetzt")}
			className="grid min-w-0 gap-2 p-2"
		>
			<div className="flex min-w-0 items-center gap-2 px-2">
				<Text as="h2" role="section" className="shrink-0">
					{germanCopy("Right now", "Gerade jetzt")}
				</Text>
				<div className="ms-auto min-w-0">
					<WorkProjectFilter
						project={search.project}
						className="w-36 sm:w-48"
						onChange={(project) =>
							navigate({
								...search,
								project,
								proposal: undefined,
								approval: undefined,
							})
						}
					/>
				</div>
				{!failed && (
					<Button
						variant="ghost"
						size="icon"
						aria-label={germanCopy("Refresh counts", "Zahlen aktualisieren")}
						title={germanCopy("Refresh counts", "Zahlen aktualisieren")}
						loading={refreshing}
						onClick={() => void refresh()}
					>
						<ArrowClockwise aria-hidden />
					</Button>
				)}
			</div>
			{failed ? (
				<LoadError
					title={germanCopy(
						"Task counts could not be loaded",
						"Aufgabenanzahlen konnten nicht geladen werden",
					)}
					error={query.error ?? viewer.error ?? running.error}
					onRetry={refresh}
					retrying={refreshing}
				/>
			) : null}
			<div className="grid min-w-0 grid-cols-3 gap-1">
				<CountLink
					label={germanCopy("Running", "Läuft")}
					detail={germanCopy(
						"Agents are working on these",
						"Agenten arbeiten daran",
					)}
					count={count("running")}
					color={SEGMENTS[0]!.color}
					href={progressHref("running")}
					current={showing("running")}
				/>
				<CountLink
					label={germanCopy("Stuck", "Steckt fest")}
					detail={germanCopy(
						"Waiting for someone to step in",
						"Wartet auf Unterstützung",
					)}
					count={count("stuck")}
					color={SEGMENTS[1]!.color}
					href={progressHref("stuck")}
					current={showing("stuck")}
				/>
				<CountLink
					label={germanCopy("Needs you", "Wartet auf dich")}
					detail={needsYouDetail}
					count={needsYouCount}
					href={workHref({ tab: "needs-you", ...scope })}
					current={search.tab === "needs-you" && !search.type}
				/>
			</div>
			{rows?.length ? (
				<div className="grid min-w-0 gap-1 px-2">
					<div
						role="img"
						aria-label={`${germanCopy("Accepted tasks by state:", "Angenommene Aufgaben nach Status:")} ${SEGMENTS.map(({ view, label }) => `${label} ${countText(count(view)!)}`).join(", ")}`}
						className="flex h-1.5 min-w-0 gap-0.5 overflow-hidden rounded-full"
					>
						{SEGMENTS.map(({ view, color }) => {
							const { value } = count(view)!;
							return value ? (
								<span
									key={view}
									className={cn("min-w-1 basis-0", color)}
									style={{ flexGrow: value }}
								/>
							) : null;
						})}
					</div>
					<div className="flex min-w-0 flex-wrap items-center gap-x-4">
						<Link variant="record" href={progressHref()}>
							<Text as="span" role="caption" tone="secondary">
								{countText({ value: rows.length, more: truncated })}{" "}
								{rows.length === 1
									? germanCopy("accepted task", "angenommene Aufgabe")
									: germanCopy("accepted tasks", "angenommene Aufgaben")}
							</Text>
						</Link>
						{SEGMENTS.slice(2).map(({ view, label, color }) => (
							<Link
								key={view}
								variant="record"
								href={progressHref(view)}
								aria-current={showing(view) ? "true" : undefined}
								className="inline-flex items-center gap-1.5"
							>
								<Dot color={color} />
								<Text as="span" role="caption" tone="secondary">
									{label} {countText(count(view)!)}
									{view === "not-started" &&
										(unknownSchedule && !scheduled
											? germanCopy(
													" (schedule unknown)",
													" (Zeitplan unbekannt)",
												)
											: ` (${countText({ value: scheduled, more: truncated || Boolean(unknownSchedule) })} ${germanCopy("scheduled", "geplant")})`)}
								</Text>
							</Link>
						))}
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="tabular-nums sm:ms-auto"
						>
							{germanCopy("Updated", "Aktualisiert")}{" "}
							{formatDateTime(new Date(query.dataUpdatedAt), {
								hour: "2-digit",
								minute: "2-digit",
							})}
						</Text>
					</div>
				</div>
			) : rows ? (
				<Text role="caption" tone="secondary" className="px-2">
					{progress.scoped
						? germanCopy(
								"No accepted tasks match these filters.",
								"Keine angenommenen Aufgaben entsprechen diesen Filtern.",
							)
						: germanCopy("No accepted tasks.", "Keine angenommenen Aufgaben.")}
				</Text>
			) : !failed ? (
				// Reserve the progress strip and its wrapping touch targets.
				<Text
					as="p"
					tone="secondary"
					role="caption"
					className="min-h-[1.625rem] px-2 max-sm:min-h-[4.375rem]"
					aria-live="polite"
				>
					{germanCopy(
						"Checking task progress…",
						"Aufgabenfortschritt wird geprüft …",
					)}
				</Text>
			) : null}
			{search.tab === "overview" && narrowedBy.length > 0 ? (
				<div className="flex min-w-0 flex-wrap items-center gap-2 px-2">
					<Text as="span" role="caption" tone="secondary">
						Counts are filtered by {narrowedBy.join(" and ")}.
					</Text>
					<Button
						variant="ghost"
						size="sm"
						onClick={() =>
							navigate({ ...search, group: undefined, q: undefined })
						}
					>
						Clear
					</Button>
				</div>
			) : null}
			{notes.length > 0 ? (
				<div role="status" className="grid px-2">
					{notes.map((note, index) => (
						<Text key={index} role="caption" tone="warning">
							{note}
						</Text>
					))}
				</div>
			) : null}
		</Surface>
	);
}

// Keep late blocker details below the list so they cannot move a visible row.
export function WorkBlockers({
	progress,
	search,
}: {
	progress: ReturnType<typeof useInProgress>;
	search: WorkHomeSearch;
}) {
	const rows = progress.viewer.data ? progress.rows : undefined;
	const blockedRows = (rows ?? []).filter(
		(row) => row.group === "stuck" || row.blocked,
	);
	if (!blockedRows.length) return null;
	return (
		<LayerCard>
			<LayerCardSecondary className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h2" role="label" weight="semibold" tone="strong">
					{germanCopy("What’s holding up work", "Was die Arbeit aufhält")}
				</Text>
				{blockedRows.length > 3 && (
					<Link
						href={workHref({
							tab: "in-progress",
							project: search.project,
							group: search.group,
							q: search.q,
						})}
						variant="navigation"
					>
						{germanCopy(
							"See all accepted tasks",
							"Alle angenommenen Aufgaben anzeigen",
						)}
					</Link>
				)}
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
					{blockedRows.slice(0, 3).map((row) => (
						<li key={row.id} className="min-w-0 px-4 py-2.5 wrap-anywhere">
							<Link href={`/work/items/${row.id}`} variant="record">
								{row.linkTitle ?? row.title}
							</Link>
							{row.creditStopped ? (
								<WorkCreditStop retryItemId={row.id} />
							) : (
								<Text as="p" role="caption" tone="secondary">
									{row.summary ?? row.reason}
								</Text>
							)}
						</li>
					))}
				</ul>
			</LayerCardPrimary>
		</LayerCard>
	);
}
