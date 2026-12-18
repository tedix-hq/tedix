import {
	WorkItemPrioritySchema,
	WorkItemRelationTypeSchema,
} from "@tedix/api-contract/schemas/work-item-record";
import { WorkItemRiskLevelSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { readFileSync } from "node:fs";
import { green } from "./format-colors";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { parseWorkDate } from "./work-date";
import {
	mutationCallable,
	ownerActionHint,
	parseExpectedWorkItemVersion,
	parseFlagChoice,
	workExecutorArg,
	workExecutorReferenceArg,
	WORK_EXIT_FAIL,
} from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import { expiresToIso } from "./work-queries";
import { resolveWorkItemId } from "./work-list-queries";
import type { WorkContext } from "./work";

export async function workParent(
	ctx: WorkContext,
	id: string,
	parent: string,
): Promise<number> {
	if (!id || !parent.trim() || parent.trim().includes(" "))
		throw new Error("work parent requires <id> <parent|none>");
	mutationCallable(ctx.work.as?.trim(), "work.set_work_item_parent");
	const expectedWorkItemVersion = parseExpectedWorkItemVersion(
		ctx.work.expectedVersion,
	);
	id = await resolveWorkItemId(ctx, id);
	const parentWorkItemId =
		parent.trim() === "none"
			? null
			: await resolveWorkItemId(ctx, parent.trim());
	const call = await boardCall(ctx, "work.set_work_item_parent", {
		id,
		parentWorkItemId,
		...(expectedWorkItemVersion === undefined
			? {}
			: { expectedWorkItemVersion }),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not set the parent of ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(`Set parent of ${id} to ${parentWorkItemId ?? "none"}.`),
	);
}

export async function workRelate(
	ctx: WorkContext,
	id: string,
	related: string,
): Promise<number> {
	const target = related.trim();
	const kind = WorkItemRelationTypeSchema.safeParse(ctx.work.kind);
	if (!id || !target || /\s/.test(target) || !kind.success)
		throw new Error(
			`work relate requires <id> <other> --kind <${WorkItemRelationTypeSchema.options.join("|")}>`,
		);
	const callable = mutationCallable(ctx.work.as?.trim(), "work.add_relation");
	const fromWorkItemId = await resolveWorkItemId(ctx, id);
	const toWorkItemId = await resolveWorkItemId(ctx, target);
	const call = await boardCall(ctx, callable, {
		id: fromWorkItemId,
		toWorkItemId,
		relationType: kind.data,
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not relate ${fromWorkItemId}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(
			`Added ${kind.data} relation from ${fromWorkItemId} to ${toWorkItemId}.`,
		),
	);
}

export async function workUnrelate(
	ctx: WorkContext,
	id: string,
	related: string,
): Promise<number> {
	const kind = WorkItemRelationTypeSchema.safeParse(ctx.work.kind);
	if (!id || !related.trim() || related.trim().includes(" ") || !kind.success)
		throw new Error(
			`work unrelate requires <id> <related> --kind <${WorkItemRelationTypeSchema.options.join("|")}>`,
		);
	mutationCallable(ctx.work.as?.trim(), "work.remove_work_relation");
	id = await resolveWorkItemId(ctx, id);
	const relatedWorkItemId = await resolveWorkItemId(ctx, related.trim());
	const call = await boardCall(ctx, "work.remove_work_relation", {
		workItemId: id,
		relatedWorkItemId,
		kind: kind.data,
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not unrelate ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	if (isRecord(call.value) && call.value.removed === false) {
		if (ctx.json) console.log(JSON.stringify(call.value));
		else
			console.error(
				`No ${kind.data} relation from ${id} to ${relatedWorkItemId}.`,
			);
		return WORK_EXIT_FAIL;
	}
	return ok(ctx, call.value, () =>
		console.log(
			`Removed ${kind.data} relation from ${id} to ${relatedWorkItemId}.`,
		),
	);
}

export async function workMove(ctx: WorkContext, id: string): Promise<number> {
	if (!id) throw new Error("work move requires a work item id");
	const project = ctx.work.project?.trim();
	if (
		!project ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
			project,
		)
	)
		throw new Error("work move requires --project <project UUID>");
	mutationCallable(ctx.work.as?.trim(), "work.update_work_item_specification");
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.update_work_item_specification", {
		id,
		projectId: project,
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not move ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(`${green("Moved", ctx.color)} ${id} to project ${project}.`),
	);
}

/** Set or clear the start date; runners are not handed Work before it. */
export async function workNotBefore(
	ctx: WorkContext,
	id: string,
	when: string,
): Promise<number> {
	const usage =
		"work not-before requires a work item id and a time such as 2026-12-01 or 2026-12-01T09:00:00Z, or clear";
	const text = when.trim();
	if (!id || !text) throw new Error(usage);
	let startAt: string | null = null;
	if (text !== "clear") {
		const at = parseWorkDate(text);
		if (!Number.isFinite(at)) throw new Error(usage);
		startAt = new Date(at).toISOString();
	}
	mutationCallable(ctx.work.as?.trim(), "work.update_work_item_specification");
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.update_work_item_specification", {
		id,
		startAt,
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not set the start date of ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(
			startAt
				? `${green("Set", ctx.color)} ${id} to start no earlier than ${startAt}. Runners are not handed it before then.`
				: `${green("Cleared", ctx.color)} the start date of ${id}.`,
		),
	);
}

export async function workPriority(
	ctx: WorkContext,
	id: string,
	level: string,
): Promise<number> {
	if (!id || !level)
		throw new Error(
			"work priority requires a work item id and low|normal|high|urgent",
		);
	const parsed = WorkItemPrioritySchema.safeParse(level);
	if (!parsed.success)
		throw new Error(
			`work priority level must be one of low|normal|high|urgent, got "${level}". Usage: tedix work priority <id> <low|normal|high|urgent>`,
		);
	const priority = parsed.data;
	mutationCallable(ctx.work.as?.trim(), "work.update_work_item_specification");
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.update_work_item_specification", {
		id,
		priority,
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not set priority for ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(`${green("Set", ctx.color)} ${id} priority to ${priority}.`),
	);
}

/** Edit the Work specification behind the server's version fence. */
export async function workEdit(ctx: WorkContext, id: string): Promise<number> {
	if (!id) throw new Error("work edit requires a work item id");
	const { title, desc, descriptionFile, doneWhen, risk, priority } = ctx.work;
	const { taskDeadline, renewPurpose, expires } = ctx.work;
	const expectedWorkItemVersion = parseExpectedWorkItemVersion(
		ctx.work.expectedVersion,
	);
	if (expires !== undefined && !renewPurpose)
		throw new Error("work edit takes --expires only with --renew-purpose");
	const clearExecutor = ctx.work.executor?.trim() === "unassigned";
	const executor = clearExecutor
		? undefined
		: workExecutorArg(ctx.work.executor);
	if (desc !== undefined && descriptionFile !== undefined)
		throw new Error(
			"work edit takes --description or --description-file, not both",
		);
	const description =
		descriptionFile === undefined
			? desc
			: readFileSync(descriptionFile, "utf8");
	const changes = {
		...(title?.trim() ? { title: title.trim() } : {}),
		...(description === undefined ? {} : { description: description.trim() }),
		...(doneWhen?.trim() ? { doneLooksLike: doneWhen.trim() } : {}),
		...(clearExecutor
			? { executorReference: null }
			: executor
				? { executorReference: workExecutorReferenceArg(executor) }
				: {}),
		...(risk === undefined
			? {}
			: {
					riskLevel: parseFlagChoice("--risk", WorkItemRiskLevelSchema, risk),
				}),
		...(priority === undefined
			? {}
			: {
					priority: parseFlagChoice(
						"--priority",
						WorkItemPrioritySchema,
						priority,
					),
				}),
		...(taskDeadline === undefined
			? {}
			: {
					taskContractDeadline: expiresToIso(
						taskDeadline,
						Date.now(),
						"--task-deadline",
					),
				}),
		...(renewPurpose
			? { purposeExceptionExpiresAt: expiresToIso(expires ?? "7d") }
			: {}),
	};
	if (Object.keys(changes).length === 0)
		throw new Error(
			"work edit needs at least one of --title, --description, --description-file, --done-when, --executor, --risk, --priority, --task-deadline, --renew-purpose",
		);
	mutationCallable(ctx.work.as?.trim(), "work.update_work_item_specification");
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.update_work_item_specification", {
		id,
		...changes,
		...(expectedWorkItemVersion === undefined
			? {}
			: { expectedWorkItemVersion }),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not edit ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(
			`${green("Edited", ctx.color)} ${id} (${Object.keys(changes).join(", ")}).`,
		),
	);
}

export async function workDuplicate(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work duplicate requires a work item id");
	const of = ctx.work.of?.trim();
	if (!of) throw new Error("work duplicate requires --of <original work id>");
	mutationCallable(ctx.work.as?.trim(), "work.mark_work_item_duplicate");
	id = await resolveWorkItemId(ctx, id);
	const original = await resolveWorkItemId(ctx, of);
	const reason = ctx.work.reason?.trim();
	const call = await boardCall(ctx, "work.mark_work_item_duplicate", {
		id,
		duplicateOfWorkItemId: original,
		...(reason ? { reason } : {}),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not close ${id} as a duplicate: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(
			`${green("Closed", ctx.color)} ${id} as a duplicate of ${original}.`,
		),
	);
}
