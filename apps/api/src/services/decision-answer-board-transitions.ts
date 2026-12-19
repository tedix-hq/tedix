import { call } from "@orpc/server";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import type { BaseContext } from "../rpc/orpc";
import {
	answerDisposition,
	answerSentence,
	type BoardAnswer,
	type DecisionCard,
} from "./decision-answer-board-inputs";

export async function settleDecisionWork(
	context: BaseContext,
	workItemId: string,
	request: DecisionCard,
	answer: BoardAnswer,
	personId: string,
) {
	const disposition = answerDisposition(answer);
	if (disposition === "propose") return;
	if (disposition === "accept") {
		const { acceptProcedure } =
			await import("../rpc/routers/work-items/work-item-accept");
		// The person who said yes answers for the work when nobody is named;
		// acceptance refuses work without an accountable owner.
		const work = await getWorkItemById(context.db, workItemId, request.orgId);
		if (work?.disposition === "proposed" && !work.accountableOwnerId)
			await updateWorkItemSpecification(context.db, {
				orgId: request.orgId,
				workItemId,
				actor: { type: "user", id: personId },
				accountableOwnerType: "user",
				accountableOwnerId: personId,
				expectedWorkItemVersion: work.version,
			});
		await call(
			acceptProcedure,
			{
				id: workItemId,
				acceptanceContract: {
					version: 1,
					doneLooksLike: (answer.kind === "answer" && answer.instruction
						? `Do what the person asked on “${request.subject}”: ${answer.instruction}`
						: `Follow through on “${request.subject}” as decided, or post a short recommendation with evidence here.`
					).slice(0, 2000),
				},
			},
			{ context },
		);
		// A Yes also gives the accepted Work an agent, so it starts.
		const { assignAgentOnYes } = await import("./decision-yes-assign");
		await assignAgentOnYes(context, {
			orgId: request.orgId,
			workItemId,
			personId,
		});
	} else {
		const { cancelFactoryWorkItemProcedure } =
			await import("../rpc/routers/work-items/work-item-review");
		await call(
			cancelFactoryWorkItemProcedure,
			{
				id: workItemId,
				reason: answerSentence(request.subject, answer).slice(0, 2000),
			},
			{ context },
		);
	}
}
