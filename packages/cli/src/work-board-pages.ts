import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkContext } from "./work";
import { type BoardResult, tediNamespace } from "./work-identity";
import { boardCall } from "./work-native";

/** Rows per native bounded board page. */
export const LIST_PAGE_SIZE = 50;

/** Backstop so a huge `--limit` cannot fan out into unbounded round trips. */
const LIST_MAX_PAGES = 40;

/** Stitch bounded native board pages without publishing partial results. */
export async function listBoard(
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
		call.value.data.length > LIST_PAGE_SIZE ||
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
