import { isRecord } from "@tedix/api-contract/utils/is-record";
import { parseObjectArgument } from "./option-values";
import type { WorkContext } from "./work";
import { mutationCallable } from "./work-identity";
import { projectArg } from "./work-list-filters";
import { boardCall } from "./work-native";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";

export async function workEpicChange(
	ctx: WorkContext,
	verb: "epic-reopen" | "epic-move",
	caseId: string,
): Promise<number> {
	if (!caseId) throw new Error(`work ${verb} requires an epic id`);
	const reopen = verb === "epic-reopen";
	const tool = reopen ? "work.reopen_epic" : "work.move_epic";
	mutationCallable(ctx.work.as?.trim(), tool);
	const extra = ctx.work.input
		? parseObjectArgument(ctx.work.input, "--input")
		: {};
	if (!reopen && !ctx.work.project?.trim())
		throw new Error("work epic-move requires --project <id>");
	const read = await boardCall(ctx, "work.get_work_case", {
		caseId,
		itemLimit: 1,
	});
	if (read.error)
		return fail(
			ctx,
			read.error,
			`Could not read epic ${caseId}: ${read.error.message}`,
		);
	const record = isRecord(read.value) ? read.value.workCase : undefined;
	if (!isRecord(record) || typeof record.version !== "number")
		throw new Error(`Epic ${caseId} returned no version`);
	const call = await boardCall(ctx, tool, {
		...extra,
		caseId,
		expectedVersion: record.version,
		...(reopen ? {} : { projectId: ctx.work.project?.trim() }),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not run work ${verb}: ${call.error.message}`,
		);
	return ok(ctx, call.value, () =>
		console.log(JSON.stringify(call.value, null, 2)),
	);
}

export async function workEpics(ctx: WorkContext): Promise<number> {
	if (ctx.work.as)
		throw new Error(
			"work epics uses the credential-scoped canonical read; remove --as",
		);
	const limit = ctx.work.limit ?? 50;
	const pageSize = 100;
	const extra = ctx.work.input
		? parseObjectArgument(ctx.work.input, "--input")
		: {};
	const paginate = !Object.hasOwn(extra, "limit") && limit > pageSize;
	const input = {
		limit: paginate ? pageSize : limit,
		...projectArg(ctx.work.project),
		...extra,
		...(!ctx.work.all
			? { stages: ["investigating", "planning", "executing", "monitoring"] }
			: {}),
	};
	const rows: (Record<string, unknown> & {
		finishedItemCount?: number;
		totalItemCount?: number;
		targetResolutionAt?: string | null;
	})[] = [];
	let pageInput: Record<string, unknown> = input;
	let nextCursor: unknown;
	while (true) {
		const call = await boardCall(ctx, "work.list_work_cases", pageInput);
		if (call.error) return fail(ctx, call.error, call.error.message);
		const page = itemsFromList(call.value);
		rows.push(...page);
		nextCursor = isRecord(call.value) ? call.value.nextCursor : null;
		if (!paginate || !nextCursor || page.length === 0 || rows.length >= limit)
			break;
		pageInput = {
			...input,
			cursor: nextCursor,
			limit: Math.min(pageSize, limit - rows.length),
		};
	}
	return ok(ctx, { data: rows, nextCursor }, () => {
		console.log("ID\tTITLE\tKIND\tSTAGE\tOPEN ITEMS\tPROGRESS\tTARGET DATE");
		for (const epic of rows) {
			const progress =
				typeof epic.finishedItemCount === "number" &&
				typeof epic.totalItemCount === "number"
					? `${epic.finishedItemCount}/${epic.totalItemCount}`
					: "—";
			console.log(
				`${epic.id}\t${epic.title}\t${epic.kind}\t${epic.stage}\t${epic.openItemCount}\t${progress}\t${epic.targetResolutionAt?.slice(0, 10) ?? "—"}`,
			);
		}
		if (nextCursor)
			console.log(
				`More epics: tedix work epics${ctx.work.all ? " --all" : ""}${ctx.work.project ? ` --project ${ctx.work.project}` : ""} --input '${JSON.stringify({ cursor: nextCursor })}'`,
			);
	});
}
