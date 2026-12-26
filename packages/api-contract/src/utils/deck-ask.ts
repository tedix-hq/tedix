import { outlivesClosedWork } from "./request-outlives-work";
import type { DeckAskKind } from "../schemas/attention";
import type { DecisionEnvelope } from "../schemas/os-decision-deck";
import { calendarDay } from "./card-schedule";
import defaults from "../assets/deck-pipeline.v1.json";
import { agentDecisionReviewIds } from "./agent-decision-journal";
import { classifyDeckAsk } from "./deck-qualification";
import type { DeckPipelineConfig } from "../schemas/deck-pipeline";
import { OUTBOUND_SCHEMA, outboundIsPending } from "../schemas/outbound";

export const DECK_ASK_KINDS = [
	"task",
	"send",
	"decide",
	"approve_draft",
	"answer",
	"consent",
] as const satisfies readonly DeckAskKind[];

export const DECK_ASK_LABELS: Record<DeckAskKind, string> = {
	task: "Task for you",
	send: "Send",
	decide: "Decide",
	approve_draft: "Approve draft",
	answer: "Answer",
	consent: "Consent",
};

type AskSource = {
	kind: string;
	label?: string;
	decision?: DecisionEnvelope | null;
	factory?: { draft?: string | null } | null;
	request?: {
		subject?: string;
		prompt?: string;
		metadata?: Record<string, unknown> | null;
		expiresAt?: string | null;
		creatorType?: string | null;
	} | null;
};

/** Derived from typed card data: card kind, decision effects and factory draft text. */
export function deckAskKind(
	card: AskSource,
	qualification?: DeckPipelineConfig["qualification"],
): DeckAskKind {
	const response = classifyDeckAsk(
		{
			kind: card.kind,
			subject: card.request?.subject ?? card.label,
			prompt: card.request?.prompt,
			metadata: card.request?.metadata,
			decision: card.decision,
		},
		qualification,
	);
	if (response.responseKind === "task") return "task";
	const effects = card.decision?.protectedEffects ?? [];
	if (
		card.kind === "approval" ||
		effects.includes("consent") ||
		Boolean(card.request?.metadata?.localImport)
	)
		return "consent";
	if (card.kind === "outbound" || effects.includes("message")) return "send";
	if (card.factory?.draft?.trim() || card.decision?.preview?.body.trim())
		return "approve_draft";
	if (card.kind === "question")
		return response.responseKind === "choice" ? "decide" : "answer";
	return "decide";
}

export function hasReviewTargetDeadline(metadata: Record<string, unknown>) {
	return (
		metadata.deadlineOrigin === "review_target" ||
		(typeof metadata.deadlineBasis === "string" &&
			/\b(?:triage|review target)\b/i.test(metadata.deadlineBasis))
	);
}

/** A review/triage target is scheduling metadata, never a source deadline. */
export function sourceInteractionDeadline(
	dueAt: string | null | undefined,
	metadata: Record<string, unknown> = {},
): string | null {
	if (hasReviewTargetDeadline(metadata)) return null;
	return dueAt && Number.isFinite(Date.parse(dueAt)) ? dueAt : null;
}

/** A live handoff or an approval explicitly marked urgent by its producer. */
export function isUrgentRuntimeApproval(approval: {
	review: { intent: string };
	payload: Record<string, unknown>;
}): boolean {
	return (
		approval.review.intent === "browser_takeover" ||
		approval.payload.urgency === "now" ||
		approval.payload.urgency === "urgent"
	);
}

/** Source due dates and explicit decision deadlines. Approval expiry is a decision window. */
export function deckCardDeadline(card: {
	dueAt?: string | null;
	decision?: { expiresAt?: string } | null;
}): string | null {
	const values = [card.dueAt, card.decision?.expiresAt].filter(
		(value): value is string =>
			typeof value === "string" && Number.isFinite(Date.parse(value)),
	);
	return values.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}

/** A date-only deadline stays current through that whole day in the viewer's timezone. */
export function deadlineOverdue(
	deadline: string | null | undefined,
	now: Date,
	timeZone?: string,
): boolean {
	if (!deadline) return false;
	if (/^\d{4}-\d{2}-\d{2}$/.test(deadline))
		return deadline < calendarDay(now, timeZone);
	const at = Date.parse(deadline);
	return Number.isFinite(at) && at < now.getTime();
}

export function draftedNotSent(
	card: { askKind: DeckAskKind; requestedAt?: string | null },
	now: Date,
	staleDraftHours: number,
): boolean {
	const at = Date.parse(card.requestedAt ?? "");
	return (
		card.askKind === "send" &&
		Number.isFinite(at) &&
		now.getTime() - at >= staleDraftHours * 3_600_000
	);
}

/** The ask's own expiry passed: the event is over, so the card is expired, not overdue. */
export function deckCardExpired(
	card: {
		decision?: { expiresAt?: string } | null;
		runtimeApproval?: { expiresAt?: string | null } | null;
		request?: { expiresAt?: string | null } | null;
	},
	now: Date,
): boolean {
	return [
		card.decision?.expiresAt,
		card.runtimeApproval?.expiresAt,
		card.request?.expiresAt,
	].some((value) => {
		const at = Date.parse(value ?? "");
		return Number.isFinite(at) && at <= now.getTime();
	});
}

/** A captured update has no executable choice. Its author can mark optional work explicitly. */
export function informationalCapture(metadata: Record<string, unknown>) {
	const lane = metadata.laneBlocker;
	// Older dispatchers attached the sentences that triggered the hold. Require an explicit optional marker on every match.
	if (
		metadata.source === "lane-dispatch-blocker" &&
		lane &&
		typeof lane === "object" &&
		"kind" in lane &&
		lane.kind === "owner_delegation" &&
		"matchedActions" in lane &&
		Array.isArray(lane.matchedActions) &&
		lane.matchedActions.length > 0 &&
		lane.matchedActions.every(
			(match) =>
				match &&
				typeof match.sentence === "string" &&
				/^optional\s*:\s*\S/i.test(match.sentence.trim()),
		)
	)
		return true;
	const attention = metadata.attention;
	if (
		metadata.schema !== "tedix.decision-capture.v1" ||
		typeof attention !== "object" ||
		!attention ||
		!("kind" in attention)
	)
		return false;
	return (
		attention.kind === "fyi" ||
		(attention.kind === "optional" &&
			!metadata.approvalOperation &&
			!metadata.localImport &&
			!metadata.decisionDeck)
	);
}

type CardRequest = {
	metadata?: Record<string, unknown> | null;
	creatorType?: string | null;
	creatorId?: string | null;
	kind?: string | null;
	subject?: string | null;
	prompt?: string | null;
};

/** The one rule for a request its Work's state must not withdraw. */
export function deckRequestOutlivesWork(request: CardRequest) {
	return outlivesClosedWork({
		kind: request.kind ?? "",
		subject: request.subject ?? "",
		prompt: request.prompt ?? "",
		creatorType: request.creatorType ?? "",
		creatorId: request.creatorId ?? "",
		metadata: request.metadata ?? {},
	});
}

/**
 * The card's Work Item finished or was cancelled, so the ask was handled,
 * unless the open request still needs its answer (money, credentials, a
 * protected effect).
 */
export function deckCardHandled(card: {
	workItem?: { disposition?: string | null } | null;
	request?: (CardRequest & { status?: string | null }) | null;
}): boolean {
	if (agentDecisionReviewIds(card.request?.metadata, card.request?.creatorType))
		return false;
	const disposition = card.workItem?.disposition;
	if (disposition !== "completed" && disposition !== "cancelled") return false;
	const request = card.request;
	return !(
		request &&
		(request.status ?? "open") === "open" &&
		deckRequestOutlivesWork(request)
	);
}

const stalePatterns = new Map<string, RegExp>();
function staleRegex(pattern: string): RegExp {
	let regex = stalePatterns.get(pattern);
	if (!regex) {
		regex = new RegExp(pattern, "iu");
		stalePatterns.set(pattern, regex);
	}
	return regex;
}

/** Withdrawal is different from an ordinary actionable missed deadline. */
export function deckCardStale(
	card: {
		dueAt?: string | null;
		decision?: { expiresAt?: string } | null;
		request?: {
			subject?: string;
			prompt?: string;
			expiresAt?: string | null;
			metadata?: Record<string, unknown> | null;
			creatorType?: string | null;
			creatorId?: string | null;
			kind?: string | null;
		} | null;
		workItem?: { disposition?: string | null } | null;
	},
	now: Date,
	config: DeckPipelineConfig["qualification"] = defaults.qualification,
	timeZone?: string,
) {
	if (!config.enabled) return false;
	// A decision review is withdrawn by its decisions' outcomes, not by the
	// state of the Work Item it is filed under.
	if (agentDecisionReviewIds(card.request?.metadata, card.request?.creatorType))
		return false;
	// A blocked or expired run pauses the Work; a protected ask still stands.
	if (
		config.blockedDispositions.includes(card.workItem?.disposition ?? "") &&
		!deckRequestOutlivesWork(card.request ?? {})
	)
		return true;
	if (!deadlineOverdue(deckCardDeadline(card), now, timeZone)) return false;
	const metadata = card.request?.metadata;
	const face = metadata?.cardPresentation;
	const faceBody =
		face &&
		typeof face === "object" &&
		"body" in face &&
		typeof face.body === "string"
			? face.body
			: "";
	const text = [
		card.request?.subject,
		card.request?.prompt,
		typeof metadata?.cardContent === "string" ? metadata.cardContent : "",
		faceBody,
	]
		.filter(Boolean)
		.join("\n");
	return staleRegex(config.stalePattern).test(text);
}

/** One derivation for every Deck surface: API projection, OS rows and MCP view. */
export function deckAsk(
	card: AskSource & {
		dueAt?: string | null;
		requestedAt?: string | null;
		runtimeApproval?: { expiresAt?: string | null } | null;
		workItem?: { disposition?: string | null } | null;
	},
	now: Date,
	options: {
		timeZone?: string;
		staleDraftHours?: number;
		qualification?: DeckPipelineConfig["qualification"];
	} = {},
) {
	const response = classifyDeckAsk(
		{
			kind: card.kind,
			subject: card.request?.subject ?? card.label,
			prompt: card.request?.prompt,
			metadata: card.request?.metadata,
			decision: card.decision,
		},
		options.qualification,
	);
	const askKind = deckAskKind(card, options.qualification);
	const deadline = deckCardDeadline(card);
	const handled = deckCardHandled(card);
	const expired =
		!handled &&
		(deckCardExpired(card, now) ||
			deckCardStale(card, now, options.qualification, options.timeZone));
	const actionable =
		!handled &&
		!expired &&
		(response.responseKind !== "task" || response.ownerTask !== null);
	return {
		askKind,
		...response,
		actionable,
		deadline,
		// Overdue only while the ask can still be acted on.
		overdue: actionable && deadlineOverdue(deadline, now, options.timeZone),
		...(handled ? { handled } : {}),
		...(expired ? { expired } : {}),
		draftedNotSent:
			card.request?.metadata?.schema === OUTBOUND_SCHEMA &&
			typeof card.request.metadata.outboundStatus === "string"
				? actionable && outboundIsPending(card.request.metadata.outboundStatus)
				: draftedNotSent(
						{ askKind, requestedAt: card.requestedAt },
						now,
						options.staleDraftHours ?? 24,
					),
	};
}
