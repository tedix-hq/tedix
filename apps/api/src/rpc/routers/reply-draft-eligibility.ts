import { isRecord } from "@tedix/api-contract/utils/is-record";
import { needsHumanWorkAttention } from "@tedix/api-contract/utils/human-only-ask";
import type { AgentReplyDraftIneligibleReason } from "@tedix/api-contract/schemas/agent-reply-draft";
import type { AgentTurnTriagePolicy } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import type { AgentTurnDefaults } from "@tedix/api-contract/schemas/agent-turn-defaults";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { publishMcpInteractionResponse } from "../../lib/mcp-subscription-events";
import type { BaseContext } from "../orpc";
import {
	DECISION_CAPTURE_SCHEMA,
	type InteractionRow,
	recordedAskProbability,
	recordedLabel,
} from "./agent-turn-attention";
import { attentionKindOf } from "./agent-turn-triage-scoring";

/**
 * The owner classifier's pick drafts the reply at or above this probability.
 * Lower than lesson routing's ROUTE_THRESHOLD: a wrong owner here only drafts
 * a reply the user still reviews or the gate checks, while a wrong lesson
 * owner writes into that tedi's memory. "No owner" is one of the options, so
 * a tedi picked over it with a majority is a fair owner.
 */
export const REPLY_DRAFT_ROUTE_THRESHOLD = 0.5;

/** The tedi that drafts first: the classifier's pick, when sure enough. */
export function replyDraftOwnerFrom(routing: {
	choiceTediId: string | null;
	probability: number | null;
}): string | null {
	return routing.choiceTediId &&
		(routing.probability ?? 0) >= REPLY_DRAFT_ROUTE_THRESHOLD
		? routing.choiceTediId
		: null;
}

/**
 * Why a question cannot be drafted, from the question alone. Mirrors the
 * migration's insert guard: a draft is only ever proposed for an open,
 * user-targeted decision-capture question whose triage succeeded as `later`
 * with no urgent labels. Untriaged or unavailable triage is never drafted.
 */
export function replyDraftQuestionIneligibility(
	row: InteractionRow,
	observedAt: string,
): AgentReplyDraftIneligibleReason | null {
	if (
		row.status !== "open" ||
		(row.expiresAt !== null && row.expiresAt <= observedAt)
	)
		return "not_open";
	if (row.kind !== "question" || row.targetType !== "user")
		return "not_question";
	const metadata = row.metadata as Record<string, unknown>;
	if (metadata.schema !== DECISION_CAPTURE_SCHEMA)
		return "not_decision_capture";
	const triage = metadata.triage;
	if (!isRecord(triage) || triage.status !== "ok") return "untriaged";
	if (triage.urgency !== "later" || needsHumanWorkAttention(row))
		return "urgent";
	if (
		triage.urgentLabels !== undefined &&
		(!Array.isArray(triage.urgentLabels) || triage.urgentLabels.length > 0)
	)
		return "urgent";
	return null;
}

/** Answer metadata `source` of a question triage closed as acknowledged. */
const TRIAGE_FYI_SOURCE = "triage-fyi";
const TRIAGE_FYI_BODY =
	"Acknowledged (fyi): a status update that asks nothing; closed by triage.";

/**
 * True for a quiet question whose captured turn asked the user for nothing:
 * triage recorded an `asks_user` probability below the needs-you threshold
 * and no policy label (blocker, human-only step, risky action) reached its
 * urgent threshold. `scoreTriage` reports such a turn `later` with no urgent
 * labels whatever the other labels said, so they are read again here: a
 * flagged turn keeps its draft. A turn without a recorded ask is not FYI.
 */
export function isFyiTurn(
	policy: AgentTurnTriagePolicy,
	metadata: unknown,
	defaults: AgentTurnDefaults,
): boolean {
	const asks = recordedAskProbability(metadata, defaults);
	if (asks === null || attentionKindOf(asks, defaults) !== "fyi") return false;
	return policy.questions.every(
		(question) =>
			(recordedLabel(metadata, question.id) ?? 0) < question.urgentWhen.gte,
	);
}

/**
 * Close an FYI question at once as acknowledged, in the asked user's name
 * (the response insert guard admits only the target user, or a tedi's auto
 * draft) and traced to triage (`source: "triage-fyi"`). The answer carries
 * `delivery: "none"`, so it is ledgered as settled with no channel: the
 * asking session is never woken for it and it never reaches the inbox.
 * Not a draft: the leaderboard and acceptance counts never see it. False
 * when the question was answered or closed meanwhile.
 */
export async function acknowledgeFyiQuestion(
	context: BaseContext,
	actor: { type: "user"; id: string },
	request: InteractionRow,
	now: string,
): Promise<boolean> {
	const metadata = request.metadata as Record<string, unknown>;
	try {
		const response = await respondToWorkInteraction(context.db, {
			id: crypto.randomUUID(),
			orgId: request.orgId,
			interactionId: request.id,
			expectedVersion: request.version,
			responder: actor,
			responseKind: "answer",
			body: TRIAGE_FYI_BODY,
			resolvesRequest: true,
			metadata: {
				source: TRIAGE_FYI_SOURCE,
				delivery: "none",
				...(typeof metadata.sessionId === "string"
					? { sessionId: metadata.sessionId }
					: {}),
				...(typeof metadata.host === "string" ? { host: metadata.host } : {}),
			},
			now,
		});
		await publishMcpInteractionResponse(context.env, {
			organizationId: request.orgId,
			requestId: request.id,
			responseId: response.id,
			respondedAt: response.respondedAt,
		});
		return true;
	} catch (error) {
		console.warn("triage-fyi acknowledge skipped", {
			requestId: request.id,
			exception: safeExceptionTopology(error),
		});
		return false;
	}
}

export async function activeDraftingTedi(
	context: BaseContext,
	policy: AgentTurnTriagePolicy,
	organizationId: string,
) {
	const tediId = policy.drafting.tediId;
	if (!tediId) return null;
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		organizationId,
	);
	return tedi && tedi.status === "active" && tedi.retiredAt === null
		? tedi
		: null;
}

/** The drafter's own model for an owner's drafting turn; null keeps the owner's. */
export async function drafterTurnModel(
	context: BaseContext,
	drafter: NonNullable<Awaited<ReturnType<typeof activeDraftingTedi>>>,
) {
	try {
		const { tediChatTurnModel } =
			await import("../../lib/tedi-model-overrides");
		return await tediChatTurnModel(context.db, drafter);
	} catch (error) {
		console.warn("reply-draft drafter model unavailable", {
			tediId: drafter.id,
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}
