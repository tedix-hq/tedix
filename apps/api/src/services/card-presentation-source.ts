import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import { sourceInteractionDeadline } from "@tedix/api-contract/utils/deck-ask";
import { sha256Hex } from "@tedix/worker-kit/crypto";

type Source = {
	id: string;
	version: number;
	dueAt?: string | null;
	metadata: Record<string, unknown>;
};

/** Canonical version plus projected deadline, independent of writing preferences. */
export async function cardPresentationSourceFingerprint(source: Source) {
	return await sha256Hex(
		JSON.stringify({
			requestId: source.id,
			requestVersion: source.version,
			dueAt: sourceInteractionDeadline(source.dueAt, source.metadata),
		}),
	);
}

export async function bindCardPresentationSource(
	presentation: DecisionCardPresentation,
	source: Source,
): Promise<DecisionCardPresentation> {
	return presentation.version === 2
		? {
				...presentation,
				sourceFingerprint: await cardPresentationSourceFingerprint(source),
			}
		: presentation;
}
