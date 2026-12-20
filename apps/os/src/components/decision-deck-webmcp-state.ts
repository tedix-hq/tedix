import {
	webMcpError,
	webMcpResult,
	type WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import type { DeckCardAgentOutcome } from "@/lib/deck-card-agent";
import type { DecisionDeckController } from "./decision-deck-webmcp-tools";

export const SHOW_DECISION_DECK_CARD = "set_decision_deck_card";

export function outcome(result: DeckCardAgentOutcome, cardId: string) {
	return result.ok
		? webMcpResult({ cardId, status: result.status })
		: webMcpError(result.error);
}

export function guarded(
	current: () => DecisionDeckController,
	args: Record<string, unknown>,
	act: (
		state: DecisionDeckController,
		cardId: string,
	) => Promise<WebMcpToolResult>,
): Promise<WebMcpToolResult> {
	let state: DecisionDeckController;
	try {
		state = current();
	} catch {
		return Promise.resolve(
			webMcpError("Decisions is unavailable. Try again in a moment."),
		);
	}
	const cardId = typeof args.cardId === "string" ? args.cardId : "";
	if (!state.card) return Promise.resolve(webMcpError("No card is on screen."));
	if (cardId !== state.card.id)
		return Promise.resolve(
			webMcpError(
				`Card "${cardId}" is not the card on screen ("${state.card.id}"). Act only on the card in view; if the person named another card, show it with ${SHOW_DECISION_DECK_CARD} first.`,
			),
		);
	if (state.mode === "history")
		return Promise.resolve(webMcpError("Past decisions are read-only."));
	return act(state, cardId).catch(() =>
		webMcpError("The card could not be changed. Try again in a moment."),
	);
}

export function snapshot(state: DecisionDeckController) {
	const agent = state.agent?.() ?? null;
	return {
		mode: state.mode,
		card: state.card
			? {
					...state.card,
					...(agent
						? {
								answer: {
									field: agent.field,
									value: agent.value,
									suggestedAnswers: agent.suggestedAnswers,
								},
								options: agent.actions,
								preparedOptionId: agent.stagedOptionId,
							}
						: {}),
					canMarkNotUseful: Boolean(state.notUseful?.()),
					canSnooze: Boolean(
						state.later ||
						agent?.actions.some((action) => action.intent === "later"),
					),
				}
			: null,
		readiness: state.readiness,
		remaining: state.remaining,
		queue: state.queue ?? [],
	};
}
