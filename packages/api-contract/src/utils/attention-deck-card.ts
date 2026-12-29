import { deckResponseRequiresHuman } from "./deck-action-boundary";
import copySpec from "../assets/decision-card-copy.v2.json";
import {
	attentionSource,
	checkedCopy,
	displayOptions,
} from "./attention-card-display";
import {
	decisionCardActionLabel,
	decisionCardFallbackTitle,
} from "./decision-card-copy";
import { renderDecisionCardDates } from "./decision-card-dates";
import { containsCardSecret } from "./card-secrets";
import { isRecord } from "./is-record";
import { rowReviewDisplayRows } from "./row-review";
import { DECK_ASK_LABELS } from "./deck-ask";
import type { JsonValue } from "../schemas/common";
import { AttentionOfferedChoicesSchema } from "../schemas/attention-option";
import type { DeckCard, AttentionDisplayCard } from "../schemas/attention";
import { PersonalAgentContributionSchema } from "../schemas/personal-agent-inbound";
import {
	classifyDeckCard,
	type DeckRoutingPolicy,
} from "../schemas/os-decision-deck";

export function deckDisplayCard(
	card: DeckCard,
	index: number,
	input: { gadgetId?: string; timeZone?: string; osOrigin?: string } = {},
	routing?: DeckRoutingPolicy,
): AttentionDisplayCard {
	const request = card.interaction?.request;
	const metadata = request?.metadata ?? {};
	const offered = AttentionOfferedChoicesSchema.safeParse(metadata).data;
	const sourceOptions =
		card.responseKind === "choice" && card.responseOptions?.length
			? card.responseOptions
			: offered?.decisionCard?.options;
	// Null is the prepared projection's rejection of stale or unavailable copy.
	const storedCopy = checkedCopy(
		card.presentation === undefined
			? metadata.cardPresentation
			: card.presentation,
	);
	const copy = storedCopy
		? renderDecisionCardDates(
				storedCopy,
				[card.deadline ?? card.dueAt].filter((date): date is string =>
					Boolean(date),
				),
				new Date(),
				input.timeZone,
			)
		: null;
	const personal =
		request?.creatorType === "system"
			? PersonalAgentContributionSchema.safeParse(
					metadata.personalAgentContribution,
				).data
			: undefined;
	const outbound = card.interaction?.outbound?.outbound.draft;
	const draft =
		outbound?.body ??
		card.decision?.preview?.body ??
		card.factory?.draft ??
		(card.rowReview ? rowReviewDisplayRows(card.rowReview) : null);
	const critical =
		classifyDeckCard(
			{
				kind: card.kind,
				classId:
					card.decision?.classId ?? String(metadata.decisionClass ?? card.kind),
				needsPerson: true,
				risk:
					card.workApproval?.workItem.riskLevel ??
					String(metadata.riskLevel ?? ""),
				action:
					card.runtimeApproval?.actionType ??
					String(metadata.approvalOperation ?? request?.prompt ?? ""),
				protectedEffects: card.decision?.protectedEffects,
			},
			routing,
		).reason === "critical";
	const view: AttentionDisplayCard = {
		id: card.id,
		kind: card.kind,
		ask: copy?.title ?? decisionCardFallbackTitle(card.label),
		context: copy?.story ?? copy?.context ?? null,
		whyMe: copy?.whyMe ?? null,
		confidence: card.decision?.confidence ?? null,
		ifYes: copy?.story
			? null
			: (copy?.body ??
				(card.faceText === copySpec.unavailableFace
					? copySpec.unavailableFace
					: copySpec.pendingFace)),
		why: copy?.recommendation ?? null,
		stakes: copy && "stakes" in copy ? (copy.stakes ?? null) : null,
		provenance: personal
			? `${personal.sourceAgentName} · personal agent`
			: (card.interaction?.askedBy ?? (card.factory ? "Factory" : "Tedix")),
		evidenceUrl: personal?.evidenceUrl ?? null,
		dueAt: card.deadline ?? card.dueAt,
		askKind: card.askKind ?? null,
		responseKind: card.responseKind,
		...(card.rowReview ? { rowReview: card.rowReview } : {}),
		ownerTask: card.ownerTask,
		askLabel:
			card.responseKind === "task"
				? "Task for you"
				: card.askKind
					? DECK_ASK_LABELS[card.askKind]
					: null,
		overdue: card.overdue ?? false,
		...(card.handled ? { handled: true } : {}),
		...(card.expired ? { expired: true } : {}),
		draftedNotSent: card.draftedNotSent ?? false,
		source: attentionSource(card.source, input.osOrigin),
		draft: containsCardSecret(draft) ? null : draft,
		recipient: outbound?.recipient ?? null,
		subject: outbound?.subject ?? null,
		options:
			card.responseKind === "task"
				? []
				: card.decision || card.factory
					? displayOptions(card.decision, Boolean(card.factory), copy)
					: (sourceOptions?.map((option) => ({
							id: option.id,
							label: option.label,
							consequence: option.body ?? null,
							recommended:
								option.id === offered?.decisionCard?.recommendedOptionId,
						})) ?? []),
		actions: [],
		answer: "",
		needsText: false,
		status: null,
	};
	const add = (
		id: string,
		label: string,
		args: Record<string, JsonValue>,
		textArgumentPath: string | null = null,
	) => {
		const intent =
			card.decision?.options.find((option) => option.id === id)?.intent ??
			(id === "useful"
				? "approve"
				: id === "not_useful"
					? "reject"
					: undefined);
		view.actions.push({
			id,
			label: decisionCardActionLabel(copy, id, intent, label),
			arguments: {
				decision: {
					...args,
					...(input.gadgetId ? { gadgetId: input.gadgetId } : {}),
					...(input.timeZone ? { timeZone: input.timeZone } : {}),
				},
			},
			textPath: textArgumentPath ? `/cards/${index}/answer` : null,
			textArgumentPath: textArgumentPath
				? `/decision${textArgumentPath}`
				: null,
			statusPath: `/cards/${index}/status`,
		});
		if (textArgumentPath) view.needsText = true;
	};
	// Critical consent and approvals with interactive takeover stay in the OS.
	if (containsCardSecret(view))
		return {
			...view,
			options: [],
			draft: null,
			recipient: null,
			subject: null,
			provenance: "Tedix",
			evidenceUrl: null,
			ownerTask: null,
		};
	if (
		card.responseKind === "task" ||
		!copy ||
		critical ||
		card.runtimeApproval?.review.interaction
	)
		return view;
	if (!card.factory && deckResponseRequiresHuman(card, "")) return view;
	if (
		(card.kind === "outbound" ||
			card.decision?.protectedEffects.includes("message")) &&
		!draft
	)
		return view;
	if (request && card.interaction?.canRespond) {
		// Outbound approval has its own reviewed draft lifecycle; a generic answer must not imply sending.
		if (metadata.schema === "tedix.outbound.v1") return view;
		const base = {
			requestId: request.id,
			expectedRequestVersion: request.version,
		};
		if (card.decision) {
			for (const option of card.decision.options) {
				if (option.intent === "delegate") continue;
				add(option.id, option.label, {
					kind: "interaction",
					decision: {
						...base,
						responseKind: "answer",
						body: `${option.label}: ${option.consequence}`,
						resolvesRequest: option.intent !== "later",
						metadata: {
							source: "mcp-app",
							cardAction: option.id,
							decisionChoice: option.intent,
							decisionClass: card.decision.classId,
							feedbackSignal:
								option.intent === "approve" ? "approve-as-is" : "answer",
						},
					},
				});
			}
		} else if (card.responseKind === "choice" && card.responseOptions?.length) {
			for (const option of card.responseOptions)
				add(option.id, option.label, {
					kind: "interaction",
					decision: {
						...base,
						responseKind: "answer",
						body: option.body ?? option.label,
						resolvesRequest: true,
						metadata: { cardAction: option.id, source: "mcp-app" },
					},
				});
		} else if (offered?.decisionCard) {
			for (const option of offered.decisionCard.options)
				add(option.id, option.label, {
					kind: "interaction",
					decision: {
						...base,
						responseKind: "answer",
						body: option.body ?? option.label,
						resolvesRequest: true,
						metadata: { cardAction: option.id, source: "mcp-app" },
					},
				});
		} else {
			if (card.rowReview)
				add("confirm-all", `Confirm all ${card.rowReview.rows.length} rows`, {
					kind: "row_review",
					requestId: request.id,
					expectedRequestVersion: request.version,
					verdicts: card.rowReview.rows.map((row) => ({
						row: row.row,
						verdict: "confirmed",
					})),
				});
			const responseKind =
				request.kind === "input"
					? "input_provided"
					: request.kind === "coordination"
						? "coordination_update"
						: "answer";
			view.options = (offered?.suggestedAnswers ?? []).map((label, index) => ({
				id: `answer-${index}`,
				label,
				consequence: null,
			}));
			for (const option of view.options)
				add(option.id, option.label, {
					kind: "interaction",
					decision: {
						...base,
						responseKind,
						body: option.label,
						resolvesRequest: true,
						metadata: { cardAction: "answer", source: "mcp-app" },
					},
				});
			add(
				"answer",
				"Send answer",
				{
					kind: "interaction",
					decision: { ...base, responseKind, body: "", resolvesRequest: true },
				},
				"/decision/body",
			);
		}
	} else if (card.factory) {
		for (const verdict of ["useful", "not_useful"])
			add(
				verdict,
				verdict === "useful" ? "Useful" : "Not useful",
				{
					kind: "factory",
					cardId: card.id,
					expectedRevision: card.factory.revision,
					verdict,
					reason: "",
				},
				"/reason",
			);
	}
	view.actions = view.actions.filter((action) => {
		const choice = action.arguments.decision;
		if (!isRecord(choice)) return false;
		if (choice.kind === "factory" || choice.kind === "row_review") return true;
		if (choice.kind !== "interaction" || !isRecord(choice.decision))
			return false;
		return !deckResponseRequiresHuman(
			card,
			typeof choice.decision.body === "string" ? choice.decision.body : "",
		);
	});
	view.needsText = view.actions.some((action) => action.textPath !== null);
	return view;
}
