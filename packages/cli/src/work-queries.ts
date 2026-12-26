import {
	ListWorkActivityResultSchema,
	type ListWorkActivityInput,
	type WorkActivityEvent,
} from "@tedix/api-contract/schemas/work-activity";
import { WorkItemVerificationResultSchema } from "@tedix/api-contract/schemas/work-item-verification";
import { WorkListReadinessCountsSchema } from "@tedix/api-contract/schemas/work-readiness";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { dim } from "./format-colors";
import type { WorkContext } from "./work";
import { listWorkItems } from "./work-board-pages";
import { relativeTimeToIso } from "./work-date";
import { resolveWorkItemId } from "./work-item-id";
import { getWorkItem, renderWorkItemReadError } from "./work-item-read";
import { listLedgerPage } from "./work-ledger-queries";
import { projectArg } from "./work-list-filters";
import { boardCall } from "./work-native";
import { contextBriefJson, renderContextBrief } from "./work-context-render";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";
import {
	renderCapabilityBlockers,
	renderWorkReadiness,
	renderWorkVerification,
} from "./work-query-render";
import { renderWorkActivity } from "./work-render";

const MAX_ACTIVITY_PAGES = 50;

export async function workActivity(
	ctx: WorkContext,
	positional: string,
): Promise<number> {
	if (positional)
		throw new Error("work activity takes no positional arguments");
	const since =
		ctx.work.since === undefined
			? undefined
			: Date.parse(
					relativeTimeToIso(ctx.work.since, Date.now(), "--since", -1),
				);
	const scope = projectArg(ctx.work.project);
	const events: WorkActivityEvent[] = [];
	let cursor: ListWorkActivityInput["cursor"];

	for (let pageNumber = 1; ; pageNumber++) {
		const call = await boardCall(ctx, "work.list_activity", {
			...scope,
			limit: 100,
			cursor,
		});
		if (call.error)
			return fail(
				ctx,
				call.error,
				`Could not list Work activity: ${call.error.message}`,
			);

		const page = ListWorkActivityResultSchema.parse(call.value);
		const matching =
			since === undefined
				? page.events
				: page.events.filter((event) => Date.parse(event.createdAt) >= since);
		events.push(...matching);

		// History pages are newest first, so older pages cannot reenter the window.
		const truncated = page.truncated && matching.length === page.events.length;
		if (
			since === undefined ||
			!truncated ||
			pageNumber === MAX_ACTIVITY_PAGES
		) {
			const hint =
				truncated && since !== undefined
					? `Only the first ${MAX_ACTIVITY_PAGES} pages were read. Use a narrower --since window.`
					: undefined;
			return ok(
				ctx,
				{
					events,
					truncated,
					nextCursor: truncated ? page.nextCursor : null,
					...(hint ? { hint } : {}),
				},
				() => {
					console.log(renderWorkActivity(events, ctx.color));
					if (hint) console.log(hint);
					else if (truncated)
						console.log("Use --since to list changes in a time window.");
				},
			);
		}

		const next = page.nextCursor;
		if (!next || (next.id === cursor?.id && next.at === cursor.at))
			throw new Error(
				"Could not continue Work activity history: the page cursor did not advance",
			);
		cursor = next;
	}
}

export async function workReadiness(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) {
		const scope = projectArg(ctx.work.project);
		const call = await listWorkItems(ctx, {
			...scope,
			disposition: "accepted",
			workKind: "coding",
			includeCapabilityBlockers: true,
			limit: 1,
		});
		if (call.error)
			return fail(
				ctx,
				call.error,
				`Could not read coding Work readiness: ${call.error.message}`,
			);
		const counts = WorkListReadinessCountsSchema.safeParse(
			isRecord(call.value) ? call.value.readinessCounts : undefined,
		);
		if (!counts.success || !counts.data.capabilityBlockers)
			throw new Error(
				"This server did not return capability blockers for coding Work.",
			);
		const { capabilityBlockers, truncated } = counts.data;
		return ok(ctx, { ...scope, capabilityBlockers, truncated }, () =>
			renderCapabilityBlockers(capabilityBlockers, truncated),
		);
	}
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.get_work_item_readiness", { id });
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read readiness for ${id}: ${call.error.message}`,
		);
	return ok(ctx, call.value, () => renderWorkReadiness(ctx, id, call.value));
}

export async function workVerification(
	ctx: WorkContext,
	id: string,
	extra: string,
): Promise<number> {
	if (!id || extra)
		throw new Error("Usage: tedix work verification <id> [--json]");
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await boardCall(
		ctx,
		"work.get_work_item_verification_outcomes",
		{
			id: resolvedId,
		},
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not read verification for ${resolvedId}: ${call.error.message}`,
		);
	}
	const report = WorkItemVerificationResultSchema.parse(call.value);
	return ok(ctx, report, () => renderWorkVerification(report));
}

export async function workContext(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id)
		throw new Error(
			"Provide a Work Item ID. Use `tedix work find <query>` to find one.",
		);
	id = await resolveWorkItemId(ctx, id);
	const call = await getWorkItem(ctx, id);
	if (call.error) {
		return renderWorkItemReadError(
			ctx,
			id,
			call.error,
			`Could not read context for ${id}: ${call.error.message}`,
		);
	}
	// Parse-recover BEFORE branching so --json gets the compact brief too.
	// A very large single item can arrive as a truncated JSON string; recover
	// the object when it parses, else say so rather than rendering nothing.
	let parsed = call.value;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			/* leave as string */
		}
	}
	if (isRecord(parsed)) {
		// The newest Attempt carries the reason a run failed; the brief still
		// renders when this read fails. Readiness names waits such as an
		// unanswered run question that the item row alone does not show.
		const [attempts, readiness] = await Promise.all([
			listLedgerPage(
				ctx,
				"work.list_work_item_attempts",
				{ id, limit: 1 },
				"data",
				"nextCursor",
			),
			boardCall(ctx, "work.get_work_item_readiness", { id }),
		]);
		parsed = {
			...parsed,
			lastAttempt: itemsFromList(attempts.value)[0],
			readiness: readiness.error ? null : readiness.value,
		};
	}
	const value = parsed;
	if (ctx.json) {
		console.log(
			JSON.stringify(isRecord(value) ? contextBriefJson(value) : value),
		);
		return 0;
	}
	return ok(ctx, call.value, () => {
		if (isRecord(value)) renderContextBrief(value, ctx.color);
		else console.log(dim("No context available.", ctx.color));
	});
}
