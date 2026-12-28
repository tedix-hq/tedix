import { call, implement } from "@orpc/server";
import { attentionContract } from "@tedix/api-contract/contracts/attention";
import { requireOrgId } from "../org-scope";
import {
	AUTHZ,
	withAuthorization,
	withQuotedReadsWithheld,
} from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { workInteractionsContractRouter } from "./work-interactions";
import {
	deckResponseRequiresHuman,
	isFactsChangedReview,
} from "@tedix/api-contract/utils/deck-action-boundary";
import {
	listDeckCards,
	showDeck,
	showFeed,
} from "./attention-inbox-projection";

const os = implement(attentionContract).$context<BaseContext>();
const authenticated = os.use(withAuth).use(withQuotedReadsWithheld);
const read = authenticated.use(AUTHZ.messagingRead);
const designate = authenticated.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Only the authenticated human accountable owner can designate exact cards addressed to them for their Work's current Check Attempt",
		},
		"mcp:messaging.write",
	),
);
const write = authenticated.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Only bounded feedback reaches canonical interaction or sheet mutations, which revalidate the credential recipient/resource access and tenant on every write",
		},
		"mcp:messaging.write",
	),
);

export const attentionContractRouter = os.router({
	showDeck: read.showDeck.handler(({ input, context }) =>
		showDeck(context, input),
	),
	showFeed: read.showFeed.handler(({ input, context }) =>
		showFeed(context, input),
	),
	rankDeckCards: write.rankDeckCards.handler(async ({ input, context }) => {
		const { rankCurrentDeck } =
			await import("../../services/deck-curator-ranker");
		return rankCurrentDeck(context, input);
	}),
	listDeckCards: read.listDeckCards.handler(({ input, context }) =>
		listDeckCards(context, input, input.presentation === "stored"),
	),
	getDeckCard: read.getDeckCard.handler(async ({ input, context, errors }) => {
		const { loadDeckProjection } =
			await import("../../services/attention-projection");
		const projection = await loadDeckProjection(context, input);
		const card = projection.cards.find((card) => card.id === input.cardId);
		if (!card && !projection.complete)
			throw errors.CONFLICT({
				message: "Decisions inventory is incomplete; absence is unknown",
			});
		if (!card) {
			const { explainDeckCardAbsence } =
				await import("../../services/deck-card-absence");
			throw errors.NOT_FOUND({
				message: await explainDeckCardAbsence(context, input.cardId, {
					projectId: input.projectId ?? projection.config?.projectId,
					timeZone: input.timeZone,
					routing: projection.config?.routing,
					model: projection.model,
				}),
			});
		}
		const { prepareDeckCardFaces } =
			await import("../../services/deck-card-face-batch");
		const display = (
			await prepareDeckCardFaces(
				context,
				[card],
				projection.model,
				input.retrySummary,
			)
		)[0]!;
		if (card.interaction)
			return {
				...display,
				history: await call(
					workInteractionsContractRouter.cardHistory,
					{ requestId: card.interaction.request.id },
					{ context },
				),
			};
		return display;
	}),
	decideDeckCard: write.decideDeckCard.handler(
		async ({ input: requestInput, context, errors }) => {
			const input = requestInput.decision;
			if (
				input.kind === "interaction" &&
				input.decision.metadata?.cardAction === "dismiss" &&
				input.decision.resolvesRequest &&
				input.decision.responseKind === "answer"
			) {
				const { getWorkInteraction } =
					await import("@tedix/db/queries/work-items/interaction-reads");
				const orgId = requireOrgId(context);
				const review = await getWorkInteraction(context.db, {
					orgId,
					interactionId: input.decision.requestId,
				});
				if (review && isFactsChangedReview(review)) {
					const { verifiedActiveWorkActor } =
						await import("./work-items-principal");
					const actor = await verifiedActiveWorkActor(context, orgId);
					const { retireDecisionReviews } =
						await import("@tedix/db/queries/work-items/decision-review-retirement");
					const retired = await retireDecisionReviews(context.db, {
						orgId,
						now: new Date().toISOString(),
						dismiss: {
							id: review.id,
							version: input.decision.expectedRequestVersion,
							actorType: actor.type,
							actorId: actor.id,
							note: input.decision.body,
						},
					});
					if (!retired)
						throw errors.CONFLICT({
							message: "This review changed; reload the card",
						});
					return { saved: true as const, cardId: review.id };
				}
			}
			const { loadDeckProjection } =
				await import("../../services/attention-projection");
			const projection = await loadDeckProjection(context, {
				limit: 100,
				timeZone: input.timeZone,
				gadgetId: input.gadgetId,
			});
			if (!projection.complete)
				throw errors.CONFLICT({
					message: "Decisions inventory is incomplete; reload before deciding",
				});
			const cardId =
				input.kind === "factory" ||
				input.kind === "factory_changes" ||
				input.kind === "factory_restore" ||
				input.kind === "request_changes" ||
				input.kind === "restore_revision"
					? input.cardId
					: input.kind === "row_review"
						? input.requestId
						: input.kind === "interaction"
							? input.decision.requestId
							: input.kind === "work_approval"
								? `work-approval:${input.decision.proposalId}`
								: `approval:${input.decision.id}`;
			const card = projection.cards.find((card) => card.id === cardId);
			if (!card) {
				const { explainDeckCardAbsence } =
					await import("../../services/deck-card-absence");
				throw errors.NOT_FOUND({
					message: await explainDeckCardAbsence(context, cardId, {
						projectId: projection.config?.projectId,
						timeZone: input.timeZone,
						routing: projection.config?.routing,
						model: projection.model,
					}),
				});
			}
			if (
				input.kind === "request_changes" ||
				input.kind === "restore_revision"
			) {
				if (!card.interaction)
					throw errors.BAD_REQUEST({
						message: "Open the card's source to request changes",
					});
				if (input.kind === "request_changes")
					await call(
						workInteractionsContractRouter.requestCardChanges,
						{
							requestId: input.cardId,
							expectedRequestVersion: input.expectedRequestVersion,
							instruction: input.instruction,
							field: input.field,
							chips: input.chips,
							anchors: input.anchors,
						},
						{ context },
					);
				else
					await call(
						workInteractionsContractRouter.reviseCard,
						{
							requestId: input.cardId,
							expectedRequestVersion: input.expectedRequestVersion,
							expectedRevision: input.expectedRevision,
							restoreRevision: input.restoreRevision,
						},
						{ context },
					);
				return { saved: true as const, cardId: input.cardId };
			}
			if (
				input.kind === "factory" ||
				input.kind === "factory_changes" ||
				input.kind === "factory_restore"
			) {
				const { decideFactoryCard } =
					await import("./attention-sheet-decisions");
				return decideFactoryCard(
					context,
					input,
					card,
					projection.config,
					errors,
				);
			}
			if (input.kind === "row_review") {
				const { decideRowReviewCard } =
					await import("./attention-sheet-decisions");
				return decideRowReviewCard(context, input, card, errors);
			}

			const cardUrl = context.env.OS_URL
				? new URL(card.source, context.env.OS_URL).toString()
				: `Tedix OS path ${card.source}`;
			const requiresHuman = () =>
				errors.FORBIDDEN({
					message: `This decision is not bounded feedback. Open ${cardUrl}, or ask Home to obtain human approval. No response or effect was saved.`,
				});
			if (input.kind !== "interaction") throw requiresHuman();
			const request = card.interaction?.request;
			if (!request) throw requiresHuman();
			if (request.version !== input.decision.expectedRequestVersion)
				throw errors.CONFLICT({
					message: "This decision changed; reload the card",
				});
			if (deckResponseRequiresHuman(card, input.decision.body))
				throw requiresHuman();
			await call(workInteractionsContractRouter.respond, input.decision, {
				context,
			});
			return { saved: true as const, cardId: input.decision.requestId };
		},
	),
	setOwnerDecisionCheckGrant: designate.setOwnerDecisionCheckGrant.handler(
		async ({ input, context }) => {
			const { setOwnerDecisionCheckGrant } =
				await import("../../services/owner-decision-check");
			return setOwnerDecisionCheckGrant(context, input);
		},
	),
	verifyOwnerDecisionCards: read.verifyOwnerDecisionCards.handler(
		async ({ input, context }) => {
			const { verifyOwnerDecisionCards } =
				await import("../../services/owner-decision-check");
			return verifyOwnerDecisionCards(context, input);
		},
	),
	curationInbox: read.curationInbox.handler(async ({ input, context }) => {
		const { curationInbox } = await import("../../services/deck-curation");
		const { deckCurationAccess } =
			await import("../../services/deck-curation-access");
		const { orgId } = await deckCurationAccess(context, input);
		return curationInbox(context, { orgId, recipientId: input.recipientId });
	}),
	curateDeckCard: write.curateDeckCard.handler(async ({ input, context }) => {
		const { curateDeckCard } = await import("../../services/deck-curation");
		return curateDeckCard(context, input);
	}),
	retireDeckCard: write.retireDeckCard.handler(async ({ input, context }) => {
		const { retireDeckCard } = await import("../../services/deck-retirement");
		return retireDeckCard(context, input);
	}),
	getDeckPipelineStatus: read.getDeckPipelineStatus.handler(
		async ({ context }) => {
			const { getDecisionLearningConfig } =
				await import("@tedix/db/queries/decision-learning-config");
			const { readDeckPipelineStatus } =
				await import("../../services/deck-pipeline-status");
			return readDeckPipelineStatus(
				context,
				await getDecisionLearningConfig(context.db, requireOrgId(context)),
			);
		},
	),
	markDeckCardNotUseful: write.markDeckCardNotUseful.handler(
		async ({ input, context }) => {
			const { markDeckCardNotUseful } =
				await import("../../services/deck-learning");
			return markDeckCardNotUseful(context, input);
		},
	),
	removeDeckRule: write.removeDeckRule.handler(async ({ input, context }) => {
		const { removeDeckRule } = await import("../../services/deck-learning");
		return removeDeckRule(context, input);
	}),
	mergeDeckCards: write.mergeDeckCards.handler(async ({ input, context }) => {
		const { mergeDeckCards } = await import("../../services/deck-retirement");
		return mergeDeckCards(context, input);
	}),
	rankCurationInbox: write.rankCurationInbox.handler(
		async ({ input, context }) => {
			const { rankCurationInbox } =
				await import("../../services/deck-curation");
			return rankCurationInbox(context, input);
		},
	),
	listFeedForYou: read.listFeedForYou.handler(async ({ input, context }) => {
		const { loadForYouProjection } =
			await import("../../services/attention-for-you");
		return loadForYouProjection(context, input);
	}),
});
