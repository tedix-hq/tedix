import { isRecord } from "@tedix/api-contract/utils/is-record";
import { dim } from "./format-colors";
import type { WorkContext } from "./work";
import { listBoard, listWorkItems } from "./work-board-pages";
import {
	type BoardResult,
	identityBoundCallable,
	isUuid,
} from "./work-identity";
import { isResolvablePrefix } from "./work-item-id";
import {
	listDisposition,
	parseWorkFindFilters,
	parseWorkListFilters,
} from "./work-list-filters";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";
import {
	renderReadinessCounts,
	renderWorkHeading,
	renderWorkItems,
	terminalWidth,
	wrapWorkText,
} from "./work-render";
import { waitingFor } from "./work-waiting";

/**
 * `find` — discover a full work-item id when you only remember a fragment.
 * Try IDs first, then match the query words in the title or description.
 * Print the full ID for use in lifecycle commands.
 */
export async function workFind(
	ctx: WorkContext,
	query: string,
): Promise<number> {
	const { query: q, filters } = parseWorkFindFilters(ctx, query);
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
			const width = terminalWidth();
			if (matches.length === 0) {
				console.log(
					dim(wrapWorkText(`No work item matches "${q}".`, width), ctx.color),
				);
				return;
			}
			for (const m of matches) {
				console.log(renderWorkHeading(String(m.id), m, ctx.color, width));
			}
			if (pagination?.hasMore === true && total !== undefined) {
				console.log(
					dim(
						wrapWorkText(
							`Showing ${matches.length} of ${total} matches (use a higher --limit, up to 100, or a narrower query)`,
							width,
						),
						ctx.color,
					),
				);
			}
		},
	);
}

export async function workList(ctx: WorkContext, _id: string): Promise<number> {
	const { as, mine } = ctx.work;
	const base = await parseWorkListFilters(ctx);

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
		const width = terminalWidth();
		console.log(renderWorkItems(items, ctx.color, width));
		if (pagination?.hasMore === true && total !== undefined) {
			console.log(
				dim(
					wrapWorkText(
						`Showing ${items.length} of ${total} (use --offset ${nextOffset} for the next page)`,
						width,
					),
					ctx.color,
				),
			);
		}
		if (counts) console.log(wrapWorkText(renderReadinessCounts(counts), width));
		if (ctx.work.disposition === undefined && listDisposition(ctx))
			console.log(
				dim(
					wrapWorkText(
						"Accepted Work only. Add --all for proposed and finished Work, or read one with tedix work show <id>.",
						width,
					),
					ctx.color,
				),
			);
	});
}
