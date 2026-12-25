import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	AGENT_DECISION_REVIEW_CLASS,
	AGENT_DECISION_REVIEW_SOURCE,
	agentDecisionReviewText,
} from "@tedix/api-contract/utils/agent-decision-journal";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	getActiveMemberUserIdForSubject,
	listAgentDecisionRecorders,
} from "@tedix/db/queries/agent-decisions";
import { getDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { readJournalDecisions } from "./agent-decision-journal-reads";

const DAY_MS = 86_400_000;

function localParts(now: Date, timeZone: string) {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(now)
			.map((part) => [part.type, part.value]),
	);
	return {
		date: `${parts.year}-${parts.month}-${parts.day}`,
		hour: Number(parts.hour),
	};
}

async function reviewCardId(key: string) {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(key),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * At most one Deck card per person and local day, after the organization's
 * review hour, when their agents made a decision a person may want to check
 * in the last 24 hours. Routine decisions stay in the Feed digest. Rides the
 * maintenance tick; the deterministic card id makes retries harmless.
 */
export async function runAgentDecisionMorningReview(
	db: DbQueryClient,
	now: Date,
): Promise<{ agentDecisionReviews: number }> {
	if (now.getUTCMinutes() % 10 >= 2) return { agentDecisionReviews: 0 };
	const since = new Date(now.getTime() - DAY_MS).toISOString();
	const recorders = await listAgentDecisionRecorders(db, {
		since,
		limit: 25,
	}).catch((error) => {
		console.error("[agent-decision-review] recorders unavailable", {
			exception: safeExceptionTopology(error),
		});
		return [];
	});
	const configs = new Map<
		string,
		Awaited<ReturnType<typeof getDecisionLearningConfig>>
	>();
	let created = 0;
	for (const { organizationId, userId } of recorders) {
		try {
			const learning =
				configs.get(organizationId) ??
				(await getDecisionLearningConfig(db, organizationId));
			configs.set(organizationId, learning);
			const config = learning.agentDecisions;
			const local = localParts(now, learning.timezone);
			if (!config.morningReview || local.hour < config.reviewHour) continue;
			const id = await reviewCardId(
				`agent-decision-review:${organizationId}:${userId}:${local.date}`,
			);
			if (
				await getWorkInteraction(db, {
					orgId: organizationId,
					interactionId: id,
				})
			)
				continue;
			const decisions = await readJournalDecisions(
				db,
				organizationId,
				{
					since,
					limit: 100,
					recordedBy: { actors: [{ actorType: "user", actorId: userId }] },
				},
				config,
			);
			const askable = decisions.filter((d) => d.askable);
			const anchor =
				askable.find((d) => d.workItemId) ??
				decisions.find((d) => d.workItemId);
			if (askable.length === 0 || !anchor?.workItemId) continue;
			const recipient = await getActiveMemberUserIdForSubject(db, {
				organizationId,
				subject: userId,
			});
			if (!recipient) continue;
			const text = agentDecisionReviewText(decisions);
			const proposal = `Review ${askable.length} agent decision${askable.length === 1 ? "" : "s"} from overnight?`;
			const reasoning = askable
				.slice(0, 10)
				.map(
					(d) =>
						`• ${d.question} → ${d.chosen.label} (${d.agent.name}). ${d.reason.slice(0, 300)}`,
				)
				.join("\n");
			const decision = DecisionEnvelopeSchema.parse({
				version: 1,
				kind: "decision",
				classId: AGENT_DECISION_REVIEW_CLASS,
				proposal,
				whyNow: text,
				recommendation:
					"Keep them unless one looks wrong. Tell the agent which to undo.",
				reversibility: "two_way",
				// Judging an agent's judgement calls is the owner's call: this
				// routes the review to the Deck instead of the Feed.
				tasteOrStrategy: true,
				protectedEffects: [],
				blastRadius: "Decisions your agents already made",
				confidence: null,
				costOfWaiting: "The decisions stay in place until someone undoes them.",
				reasoning: reasoning || text,
				options: [
					{
						id: "keep",
						label: "Keep them",
						intent: "approve",
						consequence: "Records your review. Nothing is changed.",
						cost: "None",
					},
					{
						id: "undo-some",
						label: "Undo some",
						intent: "reject",
						consequence:
							"Say which to undo. The agent undoes it and records your correction.",
						cost: "The agent's time to undo",
					},
					{
						id: "later",
						label: "Later",
						intent: "later",
						consequence: "Keeps this review open.",
						cost: "None",
					},
				],
			});
			try {
				await createWorkInteraction(db, {
					id,
					orgId: organizationId,
					workItemId: anchor.workItemId,
					kind: "question",
					subject: proposal,
					prompt: `${text}\n\n${reasoning}`,
					creator: { type: "system", id: "tedix" },
					targetType: "user",
					targetId: recipient,
					metadata: {
						source: AGENT_DECISION_REVIEW_SOURCE,
						reviewDate: local.date,
						reason: text,
						decisionIds: askable.map((d) => d.id),
						decisionDeck: decision,
					},
					now: now.toISOString(),
				});
				created++;
			} catch (error) {
				if (
					!(await getWorkInteraction(db, {
						orgId: organizationId,
						interactionId: id,
					}))
				)
					throw error;
			}
		} catch (error) {
			console.error("[agent-decision-review] failed", {
				organizationId,
				exception: safeExceptionTopology(error),
			});
		}
	}
	return { agentDecisionReviews: created };
}
