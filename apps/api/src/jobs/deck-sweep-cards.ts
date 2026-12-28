import type { DecisionContext } from "@tedix/api-contract/schemas/decision-graph";
import type { DeckPipelineConfig } from "@tedix/api-contract/schemas/deck-pipeline";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { agentDecisionReviewIds } from "@tedix/api-contract/utils/agent-decision-journal";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { deckAsk, deckAskKind } from "@tedix/api-contract/utils/deck-ask";
import { projectDeckCards } from "@tedix/api-contract/utils/deck-projection";
import type { SweepCard } from "@tedix/api-contract/utils/deck-pipeline";
import {
	deckInteractionKind,
	interactionDeckRoute,
} from "@tedix/api-contract/utils/deck-routing";
import { laneHoldDecision } from "@tedix/api-contract/utils/lane-hold-decision";
import type { DbClient } from "@tedix/db/client";
import { listAgentDecisionsWithOutcome } from "@tedix/db/queries/agent-decisions";
import { listRestoredCardIds } from "@tedix/db/queries/work-items/card-revisions";
import type { listRecipientCards } from "@tedix/db/queries/work-items/deck-sweep";
import { criticalDeckRequest } from "../services/deck-curation";
import { readDecisionLearning } from "../services/decision-learning";

export type CardRow = Awaited<ReturnType<typeof listRecipientCards>>[number];

function isProtected(row: CardRow) {
	// A status note asks for no approval, so the words in its report (a digest
	// that mentions deleting or publishing) do not protect it; markers still do.
	const request =
		row.kind === "coordination" ? { ...row, subject: "", prompt: "" } : row;
	return (
		criticalDeckRequest(request as Parameters<typeof criticalDeckRequest>[0]) ||
		credentialCard(`${request.subject} ${request.prompt}`, row.metadata)
	);
}

/**
 * The card's answers as the person sees them: the stored ones, or the ones a
 * runner's hold request gets when it is read.
 */
function cardDecision(row: CardRow) {
	return (
		DecisionEnvelopeSchema.safeParse(row.metadata.decisionDeck).data ??
		laneHoldDecision(row) ??
		undefined
	);
}

function sweepCard(
	row: CardRow,
	dispositions: ReadonlyMap<string, string>,
): SweepCard {
	const kind = deckInteractionKind(row.kind, row.metadata);
	return {
		id: row.id,
		kind,
		subject: row.subject,
		prompt: row.prompt,
		creatorType: row.creatorType,
		creatorId: row.creatorId,
		workItemId: row.workItemId,
		workItemDisposition: row.workItemId
			? (dispositions.get(row.workItemId) ?? null)
			: null,
		dueAt: row.dueAt,
		expiresAt: row.expiresAt,
		createdAt: row.createdAt,
		metadata: row.metadata,
		protected: isProtected(row),
		askKind: deckAskKind({
			kind,
			decision: cardDecision(row),
			request: { metadata: row.metadata },
		}),
	};
}

export async function buildSweepCards(
	db: DbClient,
	{
		orgId,
		recipientId,
		rows,
		graph,
		dispositions,
		now,
		qualification,
		timeZone,
	}: {
		orgId: string;
		recipientId: string;
		rows: readonly CardRow[];
		graph: ReadonlyMap<string, DecisionContext>;
		dispositions: ReadonlyMap<string, string>;
		now: Date;
		qualification: DeckPipelineConfig["qualification"];
		timeZone: string;
	},
): Promise<SweepCard[]> {
	// The person's learned usefulness: an ask they taught away is withdrawn.
	const model = await readDecisionLearning(db, orgId, recipientId).catch(
		() => undefined,
	);
	const reviewDecisionIds = [
		...new Set(
			rows.flatMap(
				(row) => agentDecisionReviewIds(row.metadata, row.creatorType) ?? [],
			),
		),
	];
	const reviewCardIds = new Set(
		rows.flatMap((row) =>
			agentDecisionReviewIds(row.metadata, row.creatorType) ? [row.id] : [],
		),
	);
	const decided = reviewDecisionIds.length
		? await listAgentDecisionsWithOutcome(db, {
				organizationId: orgId,
				decisionIds: reviewDecisionIds,
			})
		: new Set<string>();
	const cards = rows.map((row) => {
		const review = agentDecisionReviewIds(row.metadata, row.creatorType);
		const facts = graph.get(row.id);
		const workId =
			row.workItemId ??
			facts?.chain.find((step) => step.edge.kind === "card_from_work")?.node
				.id ??
			null;
		const decision = cardDecision(row);
		const ask = deckAsk(
			{
				kind: deckInteractionKind(row.kind, row.metadata),
				dueAt: row.dueAt,
				request: row,
				decision,
				workItem: { disposition: workId ? dispositions.get(workId) : null },
			},
			now,
			{ qualification, timeZone },
		);
		return {
			...sweepCard({ ...row, workItemId: workId }, dispositions),
			askKind: ask.askKind,
			responseKind: ask.responseKind,
			learnedFeed:
				interactionDeckRoute(
					{ ...row, targetType: "user" },
					model,
					undefined,
					now,
				).heldFrom === "learned_feed",
			actionable:
				ask.actionable &&
				!(
					!review &&
					qualification.alreadyDecided &&
					facts?.priorDecision &&
					ask.responseKind !== "task"
				) &&
				!(qualification.graphDuplicates && facts?.supersededBy),
			graph: facts
				? {
						...facts,
						// The review's Work anchor is filing context, not its
						// source: it neither duplicates nor is duplicated by the
						// Work's other cards.
						duplicates: review
							? []
							: facts.duplicates.filter((id) => !reviewCardIds.has(id)),
					}
				: facts,
			...(review
				? {
						pendingDecisions: review.filter((id) => !decided.has(id)),
						workItemDisposition: null,
					}
				: {}),
		};
	});
	// Undo sticks: a card the recipient restored is never withdrawn again
	// on learned usefulness alone.
	const learned = cards.filter((card) => card.learnedFeed);
	const restored = new Set(
		await listRestoredCardIds(
			db,
			orgId,
			learned.map((card) => card.id),
		),
	);
	for (const card of learned)
		if (restored.has(card.id)) card.learnedFeed = false;
	return cards;
}

/** Open interactions that the default Deck routing would show (Feed-routed ones excluded). */
export function deckCardCount(
	rows: readonly CardRow[],
	recipient: { orgId: string; recipientId: string },
	now: Date,
	timeZone: string,
) {
	try {
		return projectDeckCards({
			requests: rows.map((row) => ({
				request: {
					...row,
					orgId: recipient.orgId,
					caseId: null,
					projectId: null,
					requestedAt: row.createdAt,
					requestedFromType: "user",
					requestedFromId: recipient.recipientId,
					creatorSessionId: null,
					state: row.status,
				},
				effectiveState: "open",
				canRespond: true,
				canCancel: false,
				workItem: null,
				responseCount: 0,
			})),
			work: [],
			runtime: [],
			now,
			timeZone,
		}).length;
	} catch {
		return rows.length;
	}
}
