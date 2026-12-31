import { defaultStringifySearch } from "@tanstack/react-router";
import {
	WorkExecutorSchema,
	type WorkExecutor,
} from "@tedix/api-contract/schemas/work-execution";
import {
	WorkItemDispositionSchema,
	WorkItemKindSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	WorkWaitKindSchema,
	type WorkWaitKind,
} from "@tedix/api-contract/schemas/work-readiness";
import { dayKey, startOfToday } from "@/lib/time";

const periods = [
	"visit",
	"today",
	"yesterday",
	"24h",
	"7d",
	"30d",
	"custom",
] as const;
export const WORK_TABS = [
	"insights",
	"overview",
	"updates",
	"needs-you",
	"in-progress",
	"planned",
	"done",
] as const;
export type WorkTab = (typeof WORK_TABS)[number];

/** What Needs you can be narrowed to. Without one it lists everything. */
export const NEEDS_YOU_TYPES = [
	"decisions",
	"approvals",
	"questions",
	"proposed",
] as const;
export type NeedsYouType = (typeof NEEDS_YOU_TYPES)[number];

/** The parts of Approvals. Without one it shows what is waiting. */
export const APPROVALS_VIEWS = ["waiting", "auto", "history"] as const;
export type ApprovalsView = (typeof APPROVALS_VIEWS)[number];

/** The lists under Planned. Without one it shows all work. */
export const PLANNED_VIEWS = ["projects", "goals", "groups"] as const;
export type PlannedView = (typeof PLANNED_VIEWS)[number];

/** What In progress can be narrowed to. Without one it lists every group. */
export const PROGRESS_VIEWS = [
	"running",
	"stuck",
	"waiting",
	"not-started",
] as const;
export type ProgressView = (typeof PROGRESS_VIEWS)[number];
export const PLANNED_WORK_ENTRY = "tedix:app/planned-work";

export type WorkHomeSearch = {
	/** Without a tab, Work opens Overview. */
	tab?: WorkTab;
	period?: (typeof periods)[number];
	from?: string;
	until?: string;
	actor?: string;
	metric?: string;
	type?: NeedsYouType;
	plan?: PlannedView;
	/** In progress: only the tasks one count stands for. */
	show?: ProgressView;
	/** Approvals: waiting (default), automatic rules or history. */
	approvals?: Exclude<ApprovalsView, "waiting">;
	/** Approvals: the proposal or runtime approval a link opens. */
	proposal?: string;
	approval?: string;
	/** Approvals: keep one tedi's requests, or one tool or action's. */
	tedi?: string;
	tool?: string;
	/** Questions: whose requests, and whether answered ones show. */
	requests?: "outbox" | "audit";
	state?: "all";
	project?: string;
	/** Planned and Done: keep one kind of Work, such as software changes. */
	kind?: WorkItem["workKind"];
	/** Planned and Done: keep one status or one executor. */
	status?: WorkItem["disposition"] | "open";
	group?: string;
	goal?: string;
	executor?: WorkExecutor;
	/** Planned: keep accepted Work that can start now, or Work that cannot yet. */
	readiness?: "ready" | "not_ready";
	waitingFor?: WorkWaitKind;
	/** Open Work that is late, or late or due within seven days. */
	due?: "overdue" | "week";
	/** Planned and Done: title text (2+ characters filter), one priority, one owner. */
	q?: string;
	priority?: WorkItem["priority"];
	owner?: string;
};

const uuid =
	/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function oneOf<T extends string>(
	values: readonly T[],
	value: unknown,
): T | undefined {
	return values.includes(value as T) ? (value as T) : undefined;
}

function id(value: unknown): string | undefined {
	return typeof value === "string" && uuid.test(value) ? value : undefined;
}

function shortText(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 200
		? value
		: undefined;
}

/**
 * Every Work URL parameter, validated. A rejected one is returned as undefined,
 * not left out: the router lays this result over the raw URL values, so a
 * missing key would let the unknown value through to the page.
 */
export function workHomeSearch(
	search: Record<string, unknown>,
): WorkHomeSearch {
	const values: WorkHomeSearch = {
		tab: oneOf(WORK_TABS, search.tab),
		period: oneOf(periods, search.period),
		from:
			typeof search.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(search.from)
				? search.from
				: undefined,
		until:
			typeof search.until === "string" &&
			/^\d{4}-\d{2}-\d{2}$/.test(search.until)
				? search.until
				: undefined,
		actor: shortText(search.actor),
		metric: shortText(search.metric),
		type: oneOf(NEEDS_YOU_TYPES, search.type),
		plan: oneOf(PLANNED_VIEWS, search.plan),
		show: oneOf(PROGRESS_VIEWS, search.show),
		approvals: oneOf(["auto", "history"] as const, search.approvals),
		proposal: id(search.proposal),
		approval: id(search.approval),
		tedi: shortText(search.tedi),
		tool: shortText(search.tool),
		requests: oneOf(["outbox", "audit"] as const, search.requests),
		state: oneOf(["all"] as const, search.state),
		project: id(search.project),
		kind: WorkItemKindSchema.safeParse(search.kind).success
			? (search.kind as WorkItem["workKind"])
			: undefined,
		status: oneOf(
			["open", ...WorkItemDispositionSchema.options],
			search.status,
		),
		group: search.group === "none" ? "none" : id(search.group),
		goal: id(search.goal),
		executor: WorkExecutorSchema.safeParse(search.executor).success
			? (search.executor as WorkExecutor)
			: undefined,
		readiness: oneOf(["ready", "not_ready"] as const, search.readiness),
		waitingFor: oneOf(WorkWaitKindSchema.options, search.waitingFor),
		due: oneOf(["overdue", "week"] as const, search.due),
		q:
			typeof search.q === "string" && search.q.trim()
				? search.q.slice(0, 200)
				: undefined,
		priority: oneOf(
			["urgent", "high", "normal", "low"] as const,
			search.priority,
		),
		owner:
			typeof search.owner === "string" &&
			search.owner.length > 0 &&
			search.owner.length <= 300
				? search.owner
				: undefined,
	};
	return values;
}

export function workGroupScopeFilters(group: WorkHomeSearch["group"]): {
	epicId?: string;
	withoutWorkGroup?: boolean;
} {
	return group === "none"
		? { withoutWorkGroup: true }
		: group
			? { epicId: group }
			: {};
}

export function workListScopeFilters(
	search: Pick<WorkHomeSearch, "status" | "group" | "project" | "goal">,
) {
	return {
		...(search.status === "open" ? { openOnly: true } : {}),
		...workGroupScopeFilters(search.group),
		projectId: search.project,
		goalId: search.goal,
	};
}

export function workTitleFilter(q: string | undefined) {
	const text = q?.trim();
	return text && text.length >= 2 ? text : undefined;
}

/**
 * What the list asks the server for. Without a status filter it leaves out
 * proposed Work Items: they wait in Needs you until someone accepts them.
 */
export function workListFilters(filters: Omit<WorkHomeSearch, "tab">) {
	return {
		...workListScopeFilters(filters),
		...(filters.status === undefined
			? { excludeDisposition: "proposed" as const }
			: {}),
		...(filters.status && filters.status !== "open"
			? { disposition: filters.status }
			: {}),
		...(filters.kind ? { workKind: filters.kind } : {}),
		executor: filters.executor,
		...(filters.readiness ? { readiness: filters.readiness } : {}),
		...(filters.waitingFor ? { waitingFor: filters.waitingFor } : {}),
		...(workTitleFilter(filters.q)
			? { titleContains: workTitleFilter(filters.q) }
			: {}),
		...(filters.priority ? { priority: filters.priority } : {}),
		...(filters.owner ? { accountableOwnerId: filters.owner } : {}),
	};
}

/**
 * What Planned's list reads, so the page can start it before the list draws.
 * Without a status it lists accepted Work: finished Work has its own tab, and
 * proposals wait in Needs you.
 */
export function plannedWorkListInput(
	filters: Omit<WorkHomeSearch, "tab">,
	now = new Date(),
) {
	// Within seven days includes the seventh, so the limit is the day after it.
	const until = new Date(now);
	if (filters.due === "week") until.setDate(until.getDate() + 8);
	return {
		...workListFilters({
			...filters,
			status: filters.status ?? (filters.due ? "open" : "accepted"),
		}),
		...(filters.due
			? {
					overdueBefore: {
						day: dayKey(until.toISOString()),
						instant: startOfToday(until),
					},
				}
			: {}),
		includeCost: true,
		includeReadiness: true,
		includeWaitingFor: true,
	};
}

/** A shareable Work URL for a tab and its narrower view. */
export function workHref(search: WorkHomeSearch): string {
	return `/work${defaultStringifySearch(search)}`;
}
