import type { AgentTurnTriagePolicy } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import type { AgentTurnDefaults } from "@tedix/api-contract/schemas/agent-turn-defaults";
import {
	type AutomationEvent,
	AutomationEventSchema,
} from "@tedix/api-contract/schemas/automation-events";
import { listWorkAgentSessions } from "@tedix/db/queries/work-agent-sessions";
import { readDraftPreferences } from "../../services/decision-learning";
import type { BaseContext } from "../orpc";
import {
	askedAttention,
	type InteractionRow,
	type steeringVerdict,
} from "./agent-turn-attention";
import {
	replyDraftBoard,
	replyDraftExamples,
	replyDraftSkill,
	renderReplyDraftPrompt,
} from "./agent-turn-reply-draft-prompt";
import { steeringOf } from "./agent-turn-triage-scoring";
import {
	type activeDraftingTedi,
	drafterTurnModel,
} from "./reply-draft-eligibility";
import {
	owningDraftTediId,
	replyDraftDispatchKey,
	replyDraftFallbackDelaySeconds,
} from "./reply-draft-scheduling";

export const REPLY_DRAFT_SOURCE = "reply-draft";

/**
 * The drafting turn of one attempt: the first attempt goes to the tedi that
 * owns the question's subject; a re-request, or no clear owner, goes to the
 * configured drafter.
 */
export async function buildReplyDraftTurnEvent(
	context: BaseContext,
	queue: Queue,
	params: {
		orgId: string;
		targetUserId: string;
		request: InteractionRow;
		observedAt: string;
		policy: AgentTurnTriagePolicy;
		defaults: AgentTurnDefaults;
		steer: Awaited<ReturnType<typeof steeringVerdict>>;
		attempt: number;
		drafter: NonNullable<Awaited<ReturnType<typeof activeDraftingTedi>>>;
		key: string;
	},
): Promise<AutomationEvent> {
	const {
		orgId,
		targetUserId,
		request,
		observedAt,
		policy,
		defaults,
		steer,
		attempt,
		drafter,
		key,
	} = params;
	const tediId = drafter.id;
	const [owner, ownerTurnModel, sessions, examples, board, skill, preferences] =
		await Promise.all([
			attempt === 1
				? owningDraftTediId(context, {
						orgId,
						targetUserId: targetUserId,
						drafterTediId: tediId,
						request,
					})
				: Promise.resolve({
						tediId: null,
						probability: null,
						choiceTediId: null,
					}),
			attempt === 1
				? drafterTurnModel(context, drafter)
				: Promise.resolve(null),
			listWorkAgentSessions(context.db, {
				organizationId: orgId,
				userId: targetUserId,
				includeEnded: false,
				now: observedAt,
			}),
			replyDraftExamples(context, policy, {
				orgId,
				targetUserId: targetUserId,
				request,
			}),
			replyDraftBoard(context, orgId, request),
			replyDraftSkill(context, orgId, {
				slug: policy.drafting.skillSlug,
				tediId,
			}),
			readDraftPreferences(context.db, orgId, targetUserId),
		]);
	const source = `${REPLY_DRAFT_SOURCE}:v${defaults.replyDraft.promptVersion}`;
	console.log("reply-draft route", {
		requestId: request.id,
		attempt: attempt,
		tediId: owner.tediId ?? tediId,
		routed: owner.tediId !== null,
		probability: owner.probability,
		// The classifier's pick before the threshold: a tedi id, or none.
		choice: owner.choiceTediId ?? "none",
	});
	// The owner keeps its memory, persona and tools but drafts on the
	// drafter's fast model for this one turn.
	const turnModel = owner.tediId ? ownerTurnModel : null;
	const event = AutomationEventSchema.parse({
		kind: "tedi_turn",
		organizationId: orgId,
		tediId: owner.tediId ?? tediId,
		...(turnModel ? { turnModel } : {}),
		content: renderReplyDraftPrompt(defaults, {
			request,
			sessions,
			skillSlug: policy.drafting.skillSlug,
			skillContent: skill,
			board,
			turnTypeChoices: policy.turnTypeChoices,
			examples: [examples, preferences].filter(Boolean).join("\n"),
			attention: askedAttention(request.metadata, defaults),
			steer: steer === "steer" ? steeringOf(policy, defaults)?.draft : null,
		}),
		// One drafting turn per attempt: the dispatch ledger makes
		// redelivery and repeat requests of the same attempt no-ops.
		idempotencyKey: key,
		// A fresh conversation per attempt: a draft never queues behind, or
		// inherits the state of, the tedi's main conversation or a failed
		// earlier attempt.
		conversationId: key,
		source: owner.tediId ? `${source}:owner` : source,
	});
	if (owner.tediId && event.kind === "tedi_turn") {
		// The owner's draft is not guaranteed in time: the drafter takes the
		// next attempt unless a draft has landed by then. The timer counts
		// from the request, not from the end of this build.
		const fallbackKey = replyDraftDispatchKey(request.id, 2);
		await queue.send(
			{
				...event,
				tediId,
				turnModel: undefined,
				idempotencyKey: fallbackKey,
				conversationId: fallbackKey,
				source: `${source}:owner-timeout`,
				skipIfReplyDraftFor: request.id,
			},
			{
				delaySeconds: replyDraftFallbackDelaySeconds(
					Date.parse(observedAt),
					Date.now(),
				),
			},
		);
	}
	return event;
}
