import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useState } from "react";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import { factoryVerdictLearning } from "@tedix/api-contract/utils/card-review";
import type { ReviewCard } from "@tedix/api-contract/utils/card-review-sheet";
import { DecisionRailContext } from "@/components/decision-context-rail";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

/**
 * Records each card choice as a personal learning event and keeps the id of
 * the last one so the view can show its feedback.
 */
export function useCardReviewLearning() {
	const queryClient = useQueryClient();
	const rail = useContext(DecisionRailContext);
	const [learningEventId, setLearningEventId] = useState<string | null>(null);
	const recordChoice = useCallback(
		async (
			card: ReviewCard,
			source: CardReviewSource,
			choice: string,
			reason = "",
		) => {
			try {
				const recorded = await osApi.learningFeedback.recordInteraction({
					clientEventId: crypto.randomUUID(),
					eventKind:
						choice === "not_useful"
							? "rejected"
							: ["later", "skip"].includes(choice)
								? "ignored"
								: "accepted",
					scope: { kind: "personal" },
					surface: "decision_deck",
					targetType: "output",
					targetId: card.outputId,
					metadata: {
						...factoryVerdictLearning(source, card, reason),
						decisionChoice: choice,
						rowIndex: card.rowIndex,
						...(rail
							? {
									railOpenedBeforeDecision: rail.openedBefore(
										`${card.outputId}:${card.rowIndex}`,
									),
								}
							: {}),
						reason,
					},
				});
				setLearningEventId(recorded.event.id);
				void queryClient.invalidateQueries({
					queryKey: osQuery.learningFeedback.key(),
				});
				return recorded.event.id;
			} catch {
				// A learning outage must not turn a saved factory verdict into a failed action.
				return undefined;
			}
		},
		[queryClient, rail],
	);
	return { learningEventId, recordChoice };
}
