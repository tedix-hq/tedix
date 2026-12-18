import { WorkItemClassSchema } from "@tedix/api-contract/schemas/work-item-record";
import {
	WorkItemDispositionSchema,
	WorkItemKindSchema,
} from "@tedix/api-contract/schemas/work-item-fields";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { dim } from "./format-colors";
import type { WorkContext } from "./work";
import { parseWorkDate } from "./work-date";
import {
	type BoardError,
	type BoardResult,
	identityBoundCallable,
	isUuid,
	LOCAL_TEDI_EXECUTOR,
	tediNamespace,
	workExecutorArg,
} from "./work-identity";
import { boardCall } from "./work-native";
import { dispositionPaint, truncate } from "./work-format";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";
import {
	renderReadinessCounts,
	renderWorkItemsTable,
	terminalWidth,
} from "./work-render";
import { waitingFor } from "./work-waiting";

// Keep default board output bounded; native projections enforce per-page limits.
const DEFAULT_LIST_LIMIT = 20;

/** Rows per native bounded board page. */
export const LIST_PAGE_SIZE = 50;

/** Backstop so a huge `--limit` cannot fan out into unbounded round trips. */
const LIST_MAX_PAGES = 40;

/** Stitch bounded native board pages without publishing partial results. */
async function listBoard(
	ctx: WorkContext,
	callable: string,
	args: Record<string, unknown>,
): Promise<BoardResult> {
	const requested =
		typeof args.limit === "number" && Number.isFinite(args.limit)
			? Math.max(1, Math.trunc(args.limit))
			: LIST_PAGE_SIZE;
	const baseOffset =
		typeof args.offset === "number" && Number.isFinite(args.offset)
			? Math.max(0, Math.trunc(args.offset))
			: 0;

	const rows: unknown[] = [];
	let pagination: unknown;
	let readinessCounts: unknown;
	for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
		const remaining = requested - rows.length;
		if (remaining <= 0) break;
		// Omit a zero offset: single-page calls stay byte-identical to an
		// unpaged call, so server-side filters (e.g. the idPrefix resolver) are
		// visibly not doing a client-side scan.
		const pageOffset = baseOffset + rows.length;
		const pageArgs = {
			...args,
			limit: Math.min(LIST_PAGE_SIZE, remaining),
			...(pageOffset > 0 ? { offset: pageOffset } : {}),
		};
		const result = await listBoardPage(ctx, callable, pageArgs);
		if (result.error) {
			// Partial pages are not a usable board view; surface the failure.
			return result;
		}
		const value = isRecord(result.value) ? result.value : undefined;
		const pageRows = Array.isArray(value?.data) ? value.data : [];
		rows.push(...pageRows);
		pagination = value?.pagination;
		// The server counts readiness once, on the first page of the list.
		readinessCounts ??= value?.readinessCounts;
		const hasMore = isRecord(pagination) ? pagination.hasMore === true : false;
		if (pageRows.length < pageArgs.limit || !hasMore) break;
	}

	const total = isRecord(pagination) ? pagination.total : undefined;
	return {
		value: {
			data: rows,
			pagination: {
				limit: requested,
				offset: baseOffset,
				...(typeof total === "number" ? { total } : {}),
				hasMore:
					typeof total === "number" ? baseOffset + rows.length < total : false,
			},
			...(readinessCounts === undefined ? {} : { readinessCounts }),
		},
	};
}

/** One gateway round trip for {@link listBoard}. */
export async function listBoardPage(
	ctx: WorkContext,
	callable: string,
	args: Record<string, unknown>,
): Promise<BoardResult> {
	const namespace = ctx.work.as
		? tediNamespace(ctx.work.as)
		: callable.slice(0, callable.indexOf("."));
	const { includeReadinessReasons, view: requestedView, ...filters } = args;
	const view =
		requestedView ??
		(typeof args.idPrefix === "string" ||
		typeof args.titleContains === "string" ||
		typeof args.searchText === "string"
			? "resolve"
			: "board");
	const tool = `${namespace}.list_work_item_cli_rows`;
	const request = { ...filters, view };
	let call = await boardCall(ctx, tool, {
		...request,
		...(includeReadinessReasons && !args.offset
			? { includeReadinessReasons }
			: {}),
	});
	if (
		call.error &&
		/does not accept [^.]*\bincludeReadinessReasons\b/.test(call.error.message)
	)
		call = await boardCall(ctx, tool, request);
	if (call.error) return call;
	if (
		!isRecord(call.value) ||
		call.value.view !== view ||
		!Array.isArray(call.value.data) ||
		call.value.data.length > 50 ||
		!isRecord(call.value.pagination) ||
		typeof call.value.pagination.total !== "number" ||
		typeof call.value.pagination.hasMore !== "boolean"
	)
		return {
			value: undefined,
			error: { message: "Malformed native Work board projection" },
		};
	return call;
}

/** List board rows through the canonical work namespace. */
export async function listWorkItems(
	ctx: WorkContext,
	args: Record<string, unknown>,
): Promise<BoardResult> {
	return listBoard(ctx, "work.list_work_items", args);
}

/** Work Items reference projects only by canonical UUID. */
export function projectArg(project?: string): Record<string, unknown> {
	const value = project?.trim();
	if (!value) return {};
	if (!isUuid(value)) {
		throw new Error("--project requires the canonical project UUID");
	}
	return { projectId: value };
}

// ─── Id resolution (prefix → full id) ──────────────────────────────────────

/** Shortest id prefix we will attempt to resolve — below this it's too ambiguous. */
const MIN_ID_PREFIX = 6;
/** Soft cap on `find` results so a broad title match stays bounded. */
const FIND_MAX_RESULTS = 30;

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

/**
 * True when `token` is neither a full UUID nor obvious garbage, but a plausible
 * work-item id PREFIX we should resolve org-wide: ≥6 hex chars, optionally
 * hyphenated, shorter than a full UUID. A non-hex token (e.g. a slug or a typo
 * with letters outside a-f) is passed through untouched so current behavior and
 * the board's own error message are preserved.
 */
function isResolvablePrefix(token: string): boolean {
	const t = token.trim();
	if (t.length < MIN_ID_PREFIX || t.length > 35) return false;
	if (!/^[0-9a-f-]+$/i.test(t)) return false;
	return t.replace(/-/g, "").length >= MIN_ID_PREFIX;
}

export class WorkPrefixLookupError extends Error {
	constructor(
		prefix: string,
		readonly boardError: BoardError,
	) {
		super(
			`Could not resolve work item prefix ${prefix}: ${boardError.message}`,
		);
	}
}

/**
 * Resolve a work-item id TOKEN to exactly one full id.
 *   - A full UUID is used as-is (fast path — no network).
 *   - A short hex prefix (≥6 chars) is resolved with ONE server-side-filtered
 *     `work.list_work_items` call (`idPrefix`, limit 2 — two rows are enough to
 *     prove ambiguity):
 *       0 matches  → clear "no work item matches prefix X" error
 *       1 match    → that item's full id
 *       ≥2 matches → "ambiguous prefix X matches N items: <ids+titles>" (never
 *                    guesses which one was meant)
 *   - Any other token (slug/typo) is passed through unchanged so the board's own
 *     validation reports it.
 */
export async function resolveWorkItemId(
	ctx: WorkContext,
	token: string,
): Promise<string> {
	const raw = token.trim();
	if (!raw) return token;
	if (isUuid(raw)) return raw;
	if (!isResolvablePrefix(raw)) return token;

	const prefix = raw.toLowerCase();
	const call = await listWorkItems(ctx, {
		idPrefix: prefix,
		limit: 2,
	});
	if (call.error) {
		throw new WorkPrefixLookupError(raw, call.error);
	}
	const matches = itemsFromList(call.value);
	if (matches.length === 0) {
		throw new Error(`no work item matches prefix ${raw}`);
	}
	if (matches.length > 1) {
		const candidates = matches
			.map((m) => `${String(m.id)} (${String(m.title ?? "").trim()})`)
			.join(", ");
		throw new Error(
			`ambiguous prefix ${raw} matches ${matches.length} items: ${candidates}`,
		);
	}
	const id = String(matches[0]?.id);
	ctx.errorWorkItemId ??= id;
	return id;
}

/**
 * `find` — discover a full work-item id when you only remember a fragment.
 * Try IDs first, then match the query words in the title or description.
 * Print the full ID for use in lifecycle commands.
 */
export async function workFind(
	ctx: WorkContext,
	query: string,
): Promise<number> {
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
	const q = query.trim();
	if (!/[\p{L}\p{N}]/u.test(q)) {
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
	let call: BoardResult | undefined;
	if (isUuid(q) || isResolvablePrefix(q)) {
		call = await listWorkItems(ctx, {
			idPrefix: q.toLowerCase(),
			...filters,
		});
		// A hex fragment may also be a commit SHA in the Work text.
		if (!call.error && itemsFromList(call.value).length === 0) call = undefined;
	}
	if (!call) {
		call = await listWorkItems(ctx, {
			searchText: q,
			...filters,
		});
	}
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not search work items: ${call.error.message}`,
		);
	}
	const matches = itemsFromList(call.value);
	const pagination =
		isRecord(call.value) && isRecord(call.value.pagination)
			? call.value.pagination
			: undefined;
	const total =
		typeof pagination?.total === "number" ? pagination.total : undefined;
	return ok(
		ctx,
		{ data: matches, ...(pagination ? { pagination } : {}) },
		() => {
			if (matches.length === 0) {
				console.log(dim(`No work item matches "${q}".`, ctx.color));
				return;
			}
			// id (36) + two spaces + disposition (up to 11) + two spaces.
			const width = terminalWidth();
			const titleWidth =
				width === undefined ? Infinity : Math.max(16, width - 51);
			for (const m of matches) {
				const rawDisposition = String(m.disposition ?? "—");
				const disposition = dispositionPaint(rawDisposition, ctx.color);
				console.log(
					`${String(m.id)}  ${disposition}  ${truncate(String(m.title ?? ""), titleWidth)}`,
				);
			}
			if (pagination?.hasMore === true && total !== undefined) {
				console.log(
					dim(
						`Showing ${matches.length} of ${total} matches (use a higher --limit, up to 100, or a narrower query)`,
						ctx.color,
					),
				);
			}
		},
	);
}

function workListExecutorFilter(executor: string | undefined) {
	if (executor === undefined) return {};
	return executor === LOCAL_TEDI_EXECUTOR
		? { executor: "tedi", executorType: "external_agent" }
		: { executor };
}

/** One `work list` enum filter; a typo must error, not silently widen the page. */
function listEnumArg(
	verb: "work find" | "work list",
	flag: string,
	values: readonly string[],
	value: string | undefined,
	arg: string,
): Record<string, unknown> {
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

export async function workList(ctx: WorkContext, _id: string): Promise<number> {
	const { as, project, disposition, mine, search } = ctx.work;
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
	) as { readiness?: string };
	const base: Record<string, unknown> = {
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
	if (objective) base.objectiveId = objective;
	const epicId = ctx.work.epic?.trim();
	if (epicId !== undefined) {
		if (!isUuid(epicId))
			throw new Error("work list --epic requires the canonical epic UUID");
		base.epicId = epicId;
	}
	const parent = ctx.work.parent?.trim();
	if (parent !== undefined) {
		if (!parent) throw new Error("work list --parent requires a Work Item id");
		base.parentWorkItemId = await resolveWorkItemId(ctx, parent);
	}
	const offset = ctx.work.offset?.trim();
	if (offset) {
		const parsed = Number(offset);
		if (!Number.isSafeInteger(parsed) || parsed < 0) {
			throw new Error(
				"work list --offset requires a non-negative safe integer",
			);
		}
		base.offset = parsed;
	}

	let call: BoardResult;
	if (mine) {
		if (!as) {
			throw new Error(
				"work list --mine needs --as <tediSlug> (whose items to show)",
			);
		}
		call = await listBoard(
			ctx,
			identityBoundCallable(as, "work.list_work_items", "list_work_items"),
			{ ...base, mine: true },
		);
	} else {
		call = await listWorkItems(ctx, base);
	}
	// A server from before list readiness refuses the field; list without it.
	if (
		call.error &&
		base.readiness === undefined &&
		call.error.message.includes("does not accept includeReadiness")
	) {
		delete base.includeReadiness;
		delete base.includeReadinessReasons;
		call = mine
			? await listBoard(
					ctx,
					identityBoundCallable(as!, "work.list_work_items", "list_work_items"),
					{ ...base, mine: true },
				)
			: await listWorkItems(ctx, base);
	}

	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list work items: ${call.error.message}`,
		);
	}
	const items = itemsFromList(call.value);
	// Rows with readiness say what they wait for, in the table and in --json.
	for (const item of items)
		if ("readiness" in item) item.waiting = waitingFor(item.readiness);
	const pagination =
		isRecord(call.value) && isRecord(call.value.pagination)
			? call.value.pagination
			: undefined;
	const total =
		typeof pagination?.total === "number" ? pagination.total : undefined;
	const nextOffset =
		(typeof pagination?.offset === "number" ? pagination.offset : 0) +
		items.length;
	const counts =
		isRecord(call.value) && isRecord(call.value.readinessCounts)
			? call.value.readinessCounts
			: undefined;
	return ok(ctx, call.value, () => {
		console.log(renderWorkItemsTable(items, ctx.color, terminalWidth()));
		if (pagination?.hasMore === true && total !== undefined) {
			console.log(
				dim(
					`Showing ${items.length} of ${total} (use --offset ${nextOffset} for the next page)`,
					ctx.color,
				),
			);
		}
		if (counts) console.log(renderReadinessCounts(counts));
	});
}
