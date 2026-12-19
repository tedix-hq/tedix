import type * as z from "zod";
import copySpec from "../assets/decision-card-copy.v2.json";
import type {
	AttentionDisplayCard,
	ForYouProjectionSchema,
} from "../schemas/attention";
import {
	attentionSource,
	checkedCopy,
	displayOptions,
} from "./attention-card-display";
import { decisionCardFallbackTitle } from "./decision-card-copy";

export function feedDisplayCard(
	item: z.infer<typeof ForYouProjectionSchema>["items"][number],
	osOrigin?: string,
): AttentionDisplayCard {
	const personal = item.personalAgentContribution;
	const copy = checkedCopy(item.presentation);
	return {
		id: item.id,
		kind: item.kind,
		ask:
			copy?.title ??
			(item.needsAction
				? decisionCardFallbackTitle(item.sentence)
				: item.sentence),
		context: copy?.story ?? copy?.context ?? null,
		whyMe: copy?.whyMe ?? null,
		confidence: item.decision?.confidence ?? null,
		ifYes: copy?.story
			? null
			: (copy?.body ?? (item.needsAction ? copySpec.pendingFace : null)),
		why:
			copy?.recommendation ??
			(item.needsAction ? null : item.explanation || null),
		stakes: copy?.stakes ?? null,
		provenance: personal
			? `${personal.sourceAgentName} · personal agent`
			: item.actor,
		evidenceUrl: personal?.evidenceUrl ?? null,
		dueAt: item.dueAt,
		source: attentionSource(item.source, osOrigin),
		draft: item.decision?.preview?.body ?? null,
		recipient: null,
		subject: null,
		options: item.needsAction
			? (item.options ??
				displayOptions(item.decision, item.id.startsWith("factory:"), copy))
			: [],
		actions: [],
		answer: "",
		needsText: false,
		status: null,
	};
}
