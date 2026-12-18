import { green } from "./format-colors";
import { mutationCallable, ownerActionHint } from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import { resolveWorkItemId } from "./work-list-queries";
import type { WorkContext } from "./work";

export async function workDecideReview(
	ctx: WorkContext,
	id: string,
	action: string,
): Promise<number> {
	const reason = ctx.work.reason?.trim();
	if (!id || (action !== "close" && action !== "recheck") || !reason)
		throw new Error(
			'Usage: tedix work decide-review <id> close|recheck --reason "<reason>"',
		);
	const callable = mutationCallable(
		ctx.work.as?.trim(),
		"work.decide_escalated_work_review",
	);
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, callable, { id, action, reason });
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not decide review for ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(
			action === "close"
				? `Closed ${id} by owner decision.`
				: `Queued another independent Check for ${id}.`,
		),
	);
}

export async function workRecheck(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work recheck requires a completed work item id");
	const callable = mutationCallable(
		ctx.work.as?.trim(),
		"work.open_historical_work_check",
	);
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, callable, { id });
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not request a Check of ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	const check = call.value as { id?: string } | undefined;
	const reason = ctx.work.reason?.trim();
	if (reason && check?.id) {
		const note = await boardCall(
			ctx,
			mutationCallable(ctx.work.as?.trim(), "work.add_work_item_comment"),
			{ id: check.id, body: `Reason for this Check: ${reason}` },
		);
		if (note.error)
			return fail(
				ctx,
				note.error,
				`Opened Check ${check.id} but could not save the reason: ${note.error.message}`,
			);
	}
	return ok(ctx, call.value, () =>
		console.log(
			`${green("Opened", ctx.color)} Check ${check?.id ?? ""} for ${id}.`,
		),
	);
}
