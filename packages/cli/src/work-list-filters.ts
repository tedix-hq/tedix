import {
	WorkItemDispositionSchema,
	WorkItemKindSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { WorkItemClassSchema } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkContext } from "./work";
import { parseWorkDate } from "./work-date";
import { isUuid, LOCAL_TEDI_EXECUTOR, workExecutorArg } from "./work-identity";
import { resolveWorkItemId } from "./work-item-id";

// Keep default board output bounded; native projections enforce per-page limits.
const DEFAULT_LIST_LIMIT = 20;
/** Soft cap on `find` results so a broad title match stays bounded. */
const FIND_MAX_RESULTS = 30;

/** Work Items reference projects only by canonical UUID. */
export function projectArg(project?: string): Record<string, unknown> {
	const value = project?.trim();
	if (!value) return {};
	if (!isUuid(value)) {
		throw new Error("--project requires the canonical project UUID");
	}
	return { projectId: value };
}

/** The canonical list tools accept limit 1–100; check it before any call. */
export function workLimit(
	ctx: WorkContext,
	verb: string,
	fallback: number,
): number {
	const limit = ctx.work.limit ?? fallback;
	if (!Number.isInteger(limit) || limit < 1 || limit > 100)
		throw new Error(`work ${verb} --limit requires an integer from 1 to 100`);
	return limit;
}

function workListExecutorFilter(executor: string | undefined) {
	if (executor === undefined) return {};
	return executor === LOCAL_TEDI_EXECUTOR
		? { executor: "tedi", executorType: "external_agent" }
		: { executor };
}

/** A mistyped enum filter must error rather than widening the page. */
function listEnumArg(
	verb: "work find" | "work list",
	flag: string,
	values: readonly string[],
	value: string | undefined,
	arg: string,
): Record<string, string> {
	if (value === undefined) return {};
	const trimmed = value.trim();
	if (!values.includes(trimmed))
		throw new Error(
			`${verb} ${flag} must be one of ${values.join("|")}, got "${value}"`,
		);
	return { [arg]: trimmed };
}

/** Validate a `work list` instant filter and normalize it to ISO-8601 UTC. */
function listInstantArg(
	flag: string,
	value: string | undefined,
	arg: string,
): Record<string, string> {
	if (value === undefined) return {};
	const parsed = parseWorkDate(value);
	if (!Number.isFinite(parsed))
		throw new Error(
			`work list ${flag} requires a date or ISO-8601 instant, got "${value}"`,
		);
	return { [arg]: new Date(parsed).toISOString() };
}

export function parseWorkFindFilters(ctx: WorkContext, query: string) {
	const { executor, workClass, objective, parent, search } = ctx.work;
	const unsupported = Object.entries({
		"--executor": executor,
		"--class": workClass,
		"--objective": objective,
		"--parent": parent,
		"--search": search,
	})
		.filter(([, value]) => value !== undefined)
		.map(([flag]) => flag);
	if (unsupported.length > 0) {
		throw new Error(
			`work find does not take ${unsupported.join(", ")}. Supported filters: --project, --disposition, --kind. Use --limit to cap matches.`,
		);
	}
	const term = query.trim();
	if (!/[\p{L}\p{N}]/u.test(term)) {
		throw new Error(
			"work find requires a <query> (an ID prefix or search words)",
		);
	}
	const limit = workLimit(ctx, "find", FIND_MAX_RESULTS);
	const disposition = ctx.work.disposition;
	if (disposition && !WorkItemDispositionSchema.safeParse(disposition).success)
		throw new Error(
			"work find --disposition requires a canonical Work disposition",
		);
	const filters = {
		limit,
		...projectArg(ctx.work.project),
		...(disposition ? { disposition } : {}),
		...listEnumArg(
			"work find",
			"--kind",
			WorkItemKindSchema.options,
			ctx.work.kind,
			"workKind",
		),
	};
	return { query: term, filters };
}

/**
 * A plain list is for choosing what to do next, so it leaves finished Work out.
 * Asking for a set of items (a search, parent, epic or dates) shows all of it.
 */
export function listDisposition(ctx: WorkContext): string | undefined {
	const { disposition, all, search, parent, epic, changedSince, changedUntil } =
		ctx.work;
	if (disposition !== undefined) {
		if (all)
			throw new Error("work list takes --all or --disposition, not both");
		return disposition;
	}
	const asksForSet = [search, parent, epic, changedSince, changedUntil].some(
		(value) => value !== undefined,
	);
	return all || asksForSet ? undefined : "accepted";
}

export async function parseWorkListFilters(
	ctx: WorkContext,
): Promise<Record<string, unknown>> {
	const { project, search } = ctx.work;
	const disposition = listDisposition(ctx);
	const limit = workLimit(ctx, "list", DEFAULT_LIST_LIMIT);
	if (["epic", "case"].includes(ctx.work.kind?.trim() ?? ""))
		throw new Error("Epics are listed with: tedix work epics");
	const titleContains = search?.trim();
	if (titleContains === "")
		throw new Error("work list --search requires a non-blank term");
	const { readiness } = listEnumArg(
		"work list",
		"--readiness",
		["ready", "not-ready"],
		ctx.work.readiness,
		"readiness",
	);
	const filters: Record<string, unknown> = {
		limit,
		view: "board",
		...(titleContains ? { titleContains } : {}),
		...listEnumArg(
			"work list",
			"--disposition",
			WorkItemDispositionSchema.options,
			disposition,
			"disposition",
		),
		...projectArg(project),
		...listEnumArg(
			"work list",
			"--kind",
			WorkItemKindSchema.options,
			ctx.work.kind,
			"workKind",
		),
		...listEnumArg(
			"work list",
			"--class",
			WorkItemClassSchema.options,
			ctx.work.workClass,
			"workClass",
		),
		...(ctx.work.executor === undefined
			? {}
			: workListExecutorFilter(
					workExecutorArg(ctx.work.executor, "work list --executor"),
				)),
		...listInstantArg("--changed-since", ctx.work.changedSince, "changedSince"),
		...listInstantArg("--changed-until", ctx.work.changedUntil, "changedUntil"),
		...(readiness ? { readiness: readiness.replace("-", "_") } : {}),
		includeReadiness: true,
		...(disposition?.trim() === "accepted" || readiness
			? { includeReadinessReasons: true }
			: {}),
	};
	const objective = ctx.work.objective?.trim();
	if (objective && !isUuid(objective)) {
		throw new Error(
			"work list --objective requires the canonical objective UUID",
		);
	}
	if (objective) filters.objectiveId = objective;
	const epicId = ctx.work.epic?.trim();
	if (epicId !== undefined) {
		if (!isUuid(epicId))
			throw new Error("work list --epic requires the canonical epic UUID");
		filters.epicId = epicId;
	}
	const parent = ctx.work.parent?.trim();
	if (parent !== undefined) {
		if (!parent) throw new Error("work list --parent requires a Work Item id");
		filters.parentWorkItemId = await resolveWorkItemId(ctx, parent);
	}
	const offset = ctx.work.offset?.trim();
	if (offset) {
		const parsed = Number(offset);
		if (!Number.isSafeInteger(parsed) || parsed < 0) {
			throw new Error(
				"work list --offset requires a non-negative safe integer",
			);
		}
		filters.offset = parsed;
	}
	return filters;
}
