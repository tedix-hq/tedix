import { call } from "@orpc/server";
import type { DecisionEnvelope } from "@tedix/api-contract/schemas/os-decision-deck";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { requireOrgId } from "../rpc/org-scope";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";

type DelegationEffect = Extract<
	DecisionEnvelope["options"][number]["effect"],
	{ kind: "delegate_work" }
>;

/** One bounded sentence on one line; the lane needs at least ten characters. */
function delegationScope(text: string) {
	const note = text.replace(/\s+/g, " ").trim().slice(0, 500);
	if (note.length < 10)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Write what the agent may do in one sentence",
		);
	return note;
}

export async function recordDecisionCardDelegation(
	context: BaseContext,
	effect: DelegationEffect,
	requestId: string,
	ownerId: string,
	scope: string,
) {
	const orgId = requireOrgId(context);
	const card = await getWorkInteraction(context.db, {
		orgId,
		interactionId: requestId,
	});
	const work = await getWorkItemById(context.db, effect.workItemId, orgId);
	if (!work || card?.workItemId !== work.id)
		throw createError(ErrorCodes.NOT_FOUND, "The task is unavailable");
	if (
		work.accountableOwnerType !== "user" ||
		work.accountableOwnerId !== ownerId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the task's accountable owner can allow this",
		);
	if (
		work.disposition !== "accepted" ||
		work.version !== effect.workVersion ||
		work.executorId !== effect.executor
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"The task changed since this card was made; the runner will ask again if it still needs permission",
		);
	const note = delegationScope(scope);
	const { addCommentProcedure } =
		await import("../rpc/routers/work-items/lifecycle-marketing");
	const row = await call(
		addCommentProcedure,
		{
			id: work.id,
			body: `Delegation: ${effect.executor} work-version=${work.version} ${note}`,
			metadata: {
				schema: "tedix.lane-delegation.v1",
				requestId,
				executor: effect.executor,
				workVersion: work.version,
			},
		},
		{ context },
	);
	return {
		kind: effect.kind,
		targetId: work.id,
		receiptId: row.id,
		state: "delegated",
	};
}
