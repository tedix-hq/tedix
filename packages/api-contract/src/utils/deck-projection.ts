import type * as z from "zod";
import type { ApprovalRequest } from "../contracts/tedi-approvals";
import type { DeckCard } from "../schemas/attention";
import type { DecisionLearningModel } from "../schemas/decision-learning";
import { HOME_MACHINE_WRITE_ACTION } from "../schemas/machine-constants";
import { SKILL_TOOL_CALL_KIND } from "../schemas/mcp-governance";
import {
	classifyDeckCard,
	type DeckRoutingPolicy,
} from "../schemas/os-decision-deck";
import type { WorkApprovalInboxRowSchema } from "../schemas/work-approvals";
import type { WorkInteractionInboxRowSchema } from "../schemas/work-interaction-queries";
import { cardIsDue } from "./card-schedule";
import { isCommitmentReminder } from "./commitment-reminder";
import {
	deckAsk,
	informationalCapture,
	isUrgentRuntimeApproval,
} from "./deck-ask";
import {
	applyDeckPriority,
	rankDeckCard,
	sortByDecisionFreshness,
} from "./deck-card-ranking";
import { interactionDeckRoute, type DeckRoutingReceipt } from "./deck-routing";
import { rowReviewSpec } from "./row-review";

type Request = z.infer<typeof WorkInteractionInboxRowSchema>;
type WorkApproval = z.infer<typeof WorkApprovalInboxRowSchema>;

/** Sets askKind, deadline, overdue and draftedNotSent on every projected card. */
export function annotateDeckAsk(
	cards: DeckCard[],
	now: Date,
	options: Parameters<typeof deckAsk>[2] = {},
) {
	for (const card of cards)
		Object.assign(
			card,
			deckAsk(
				{
					...card,
					request: card.interaction?.request,
					workItem: card.interaction?.workItem,
				},
				now,
				options,
			),
		);
	return cards;
}

/** Pure projection shared by the authenticated headless reader and trusted recipient summaries. */
export function projectDeckCards(input: {
	requests: readonly Request[];
	work: readonly WorkApproval[];
	runtime: readonly ApprovalRequest[];
	model?: DecisionLearningModel;
	now: Date;
	timeZone?: string;
	routing?: DeckRoutingPolicy;
	onRoute?: (route: DeckRoutingReceipt) => void;
	destination?: "deck" | "all";
	staleDraftHours?: number;
	/** Skip ranking, priority, and sorting when the caller appends more cards and sorts once after qualification. */
	deferRanking?: boolean;
}): DeckCard[] {
	const { now, timeZone, model, routing } = input;
	const cards: DeckCard[] = [];
	for (const row of input.requests) {
		const r = row.request;
		const m = r.metadata;
		if (
			row.effectiveState !== "open" ||
			!row.canRespond ||
			!cardIsDue(r, now, timeZone)
		)
			continue;
		// Automatic follow-up reminders are listed apart, never as decisions.
		if (isCommitmentReminder(m)) continue;
		if (informationalCapture(m) && input.destination !== "all") continue;
		if (
			m.schema === "tedix.outbound.v1" &&
			["reviewing", "feedback"].includes(String(m.outboundStatus))
		)
			continue;
		const { decision, kind, route } = interactionDeckRoute(
			r,
			model,
			routing,
			now,
		);
		input.onRoute?.({ id: r.id, ...route });
		if (route.destination !== "deck" && input.destination !== "all") continue;
		const project = row.workItem?.projectId ?? r.projectId ?? "Unfiled";
		const urgency =
			m.triage &&
			typeof m.triage === "object" &&
			"urgency" in m.triage &&
			m.triage.urgency === "now"
				? "now"
				: "later";
		const rowReview = rowReviewSpec(m);

		cards.push({
			id: r.id,
			kind,
			label:
				m.ownershipRoute && row.workItem
					? `Choose an owner for “${row.workItem.title}”`
					: r.subject,
			project,
			urgency,
			decision,
			source: `/work?tab=needs-you&type=decisions#card=${r.id}`,
			requestedAt: r.requestedAt,
			dueAt: r.dueAt,
			score: 0,
			...(rowReview ? { rowReview } : {}),
			interaction: row,
			...(row.objective ? { objective: row.objective } : {}),
		});
	}
	for (const row of input.work) {
		if (
			row.effectiveStatus !== "pending" ||
			!row.canDecide ||
			!cardIsDue(row.proposal, now, timeZone)
		)
			continue;
		const route = classifyDeckCard(
			{
				kind: "approval",
				classId: `approval.${row.proposal.authorityKey}`,
				action: row.proposal.authorityKey,
				risk: row.workItem.riskLevel,
				needsPerson: true,
			},
			routing,
			now,
		);
		input.onRoute?.({ id: `work-approval:${row.proposal.id}`, ...route });
		if (route.destination !== "deck" && input.destination !== "all") continue;
		cards.push({
			id: `work-approval:${row.proposal.id}`,
			kind: "approval",
			label: row.workItem.title,
			project: row.workItem.projectId ?? "Unfiled",
			urgency: row.workItem.priority === "urgent" ? "now" : "later",
			decision: null,
			source: `/work?tab=needs-you&type=decisions#card=work-approval:${row.proposal.id}`,
			requestedAt: row.proposal.requestedAt,
			dueAt: null,
			score: 0,
			workApproval: row,
			...(row.objective ? { objective: row.objective } : {}),
		});
	}
	for (const row of input.runtime) {
		if (row.status !== "pending" || !cardIsDue(row, now, timeZone)) continue;
		const classified = classifyDeckCard(
			{
				kind: "approval",
				classId: `approval.${row.actionType}`,
				action: `${row.actionType} ${String(row.payload.toolName ?? row.payload.toolId ?? "")}`,
				risk:
					typeof row.payload.riskLevel === "string"
						? row.payload.riskLevel
						: undefined,
				needsPerson: true,
				protectedEffects:
					row.review.intent === "browser_takeover" ? ["consent"] : [],
			},
			routing,
			now,
		);
		const route =
			classified.destination === "feed" &&
			(isUrgentRuntimeApproval(row) ||
				row.payload.kind === "mcp_machine_tool_call" ||
				row.payload.kind === SKILL_TOOL_CALL_KIND ||
				row.actionType === HOME_MACHINE_WRITE_ACTION) &&
			row.review.decisionMode === "approve_or_reject"
				? { ...classified, destination: "deck" as const, reason: "person_ask" }
				: classified;
		input.onRoute?.({ id: `approval:${row.id}`, ...route });
		if (route.destination !== "deck" && input.destination !== "all") continue;
		cards.push({
			id: `approval:${row.id}`,
			kind: "approval",
			label: row.description,
			project: "Organization",
			urgency: isUrgentRuntimeApproval(row) ? "now" : "later",
			decision: null,
			source: `/work?tab=needs-you&type=decisions#card=approval:${row.id}`,
			requestedAt: row.createdAt,
			dueAt: null,
			score: 0,
			runtimeApproval: row,
		});
	}
	annotateDeckAsk(cards, now, {
		timeZone,
		staleDraftHours: input.staleDraftHours,
	});
	const open = cards.filter((card) => !card.handled && !card.expired);
	if (input.deferRanking) return open;
	for (const card of open)
		card.score = rankDeckCard(
			card,
			model,
			now,
			card.interaction?.request,
		).score;
	applyDeckPriority(open, now, timeZone);
	return sortByDecisionFreshness(open, now, timeZone);
}
