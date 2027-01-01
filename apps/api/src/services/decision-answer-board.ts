import { call } from "@orpc/server";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { CREDIT_NOTICE_CARD_SCHEMA } from "@tedix/db/queries/billing/credit-notice-deck-card";
import { CREDIT_BUDGET_ALERT_CARD_SCHEMA } from "@tedix/db/queries/work-items/budgets";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
} from "@tedix/db/queries/work-items/work-item-reads";
import { PROVIDER_SPEND_NOTICE_SCHEMA } from "@tedix/db/queries/work-items/interaction-creation";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/orpc";
import {
	answerDisposition,
	answerSentence,
	type BoardAnswer,
	buildDecisionCommentInput,
	buildDecisionWorkInput,
	type DecisionCard,
} from "./decision-answer-board-inputs";
import { settleDecisionWork } from "./decision-answer-board-transitions";

const SELF_CONTAINED_NOTICE_SCHEMAS = new Set([
	CREDIT_NOTICE_CARD_SCHEMA,
	CREDIT_BUDGET_ALERT_CARD_SCHEMA,
	PROVIDER_SPEND_NOTICE_SCHEMA,
]);

/**
 * The person's answer takes effect on the board when they give it, without the
 * asking agent being alive: it is recorded on the card's Work, or on a Work
 * created once per card in the card's project. Fail-soft: the answer is
 * already durable and must not report failure here.
 */
export async function recordDecisionAnswerOnBoard(
	context: BaseContext,
	p: { orgId: string; request: DecisionCard; answer: BoardAnswer },
): Promise<{ workItemId: string; created: boolean } | null> {
	const { orgId, request, answer } = p;
	const personId = request.targetId;
	if (
		request.targetType !== "user" ||
		!personId ||
		request.kind === "coordination" ||
		// Tedix's own spend and credit notices: "Got it" needs no Work, and a raise is
		// already recorded on the card and the budget.
		SELF_CONTAINED_NOTICE_SCHEMAS.has(String(request.metadata.schema))
	)
		return null;
	try {
		let workItemId = request.workItemId;
		let created = false;
		const sentence = answerSentence(request.subject, answer);
		if (!workItemId) {
			// A Work proposal card materialises its own Work when accepted.
			if (!request.projectId || request.metadata.proposal !== undefined)
				return null;
			const sourceIntentId = `decision-card:${request.id}`;
			const lookup = () =>
				getWorkItemBySourceIntentId(context.db, { orgId, sourceIntentId });
			let work: WorkItem | null = await lookup();
			if (!work) {
				const { createProcedure } =
					await import("../rpc/routers/work-items/work-item-create");
				try {
					work = await call(
						createProcedure,
						buildDecisionWorkInput(
							request,
							answer,
							request.projectId,
							sourceIntentId,
							sentence,
						),
						{ context },
					);
					created = true;
				} catch (error) {
					work = await lookup();
					if (!work) throw error;
				}
			}
			workItemId = work.id;
			if (created)
				await settleDecisionWork(context, work.id, request, answer, personId);
		}
		const work = await getWorkItemById(context.db, workItemId, orgId);
		if (!work) return null;
		await addWorkItemCommentIfAbsent(
			context.db,
			buildDecisionCommentInput(request.id, answer, {
				orgId,
				workItemId,
				personId,
				sentence,
			}),
		);
		// A yes on a card whose Work is still only proposed makes that Work
		// actionable, carrying the person's words as the outcome.
		if (
			!created &&
			work.disposition === "proposed" &&
			request.kind !== "handoff" &&
			// Only an explicit approve option, never any typed answer.
			request.metadata.decisionDeck !== undefined &&
			answerDisposition(answer) === "accept"
		)
			await settleDecisionWork(context, workItemId, request, answer, personId);
		return { workItemId, created };
	} catch (error) {
		console.warn("[decision-answer-board] answer not recorded on the board", {
			interactionId: request.id,
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}
