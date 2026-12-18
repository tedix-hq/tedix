/**
 * Records agent decisions and their outcomes as learning events and graph links.
 * Reverted and partial outcomes also emit a signal for lesson mining.
 */

import {
	type RecordAgentDecisionInput,
	type RecordAgentDecisionOutcomeInput,
	type RecordAgentDecisionResult,
} from "@tedix/api-contract/schemas/agent-decisions";
import {
	AGENT_DECISION_OUTCOME_EVENT_KIND,
	AGENT_DECISION_OUTCOME_SCHEMA,
	AGENT_DECISION_SCHEMA,
	AGENT_DECISION_SURFACE,
	agentDecisionAskable,
	agentDecisionClassId,
	agentDecisionEnvelope,
	agentDecisionNeedsPerson,
	agentDisplayName,
	agentSessionHarness,
	slug,
} from "@tedix/api-contract/utils/agent-decision-journal";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	AGENT_DECISION_TARGET_TYPE,
	countAgentDecisionsRecordedSince,
	getAgentDecisionEvent,
} from "@tedix/db/queries/agent-decisions";
import {
	type DecisionEdgeInput,
	upsertDecisionEdges,
} from "@tedix/db/queries/decision-edges";
import { getDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import { LearningFeedbackIdempotencyConflictError } from "@tedix/db/queries/learning-feedback-errors";
import { recordLearningInteraction } from "@tedix/db/queries/learning-interactions";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import { createError, ErrorCodes } from "../rpc/orpc";
import {
	journalActor,
	type JournalContext,
} from "./agent-decision-journal-identity";
import { observedLearningEventId } from "./learning-interaction-recorder";

/** Same surface the learning-feed miner groups agent mistakes on. */
const AGENT_MISTAKE_SURFACE = "work_fix";
const JOURNAL_PRODUCER = "agent-decision-journal";
const EDGE_SOURCE = "agent_decision";
const MAX_BACKDATE_MS = 30 * 86_400_000;
const MAX_SKEW_MS = 5 * 60_000;

function decisionTime(occurredAt: string | undefined, now: Date): string {
	if (!occurredAt) return now.toISOString();
	const at = Date.parse(occurredAt);
	if (at > now.getTime() + MAX_SKEW_MS || at < now.getTime() - MAX_BACKDATE_MS)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"occurredAt must be within the last 30 days and not in the future",
		);
	return new Date(at).toISOString();
}

async function recordOnce(
	db: DbQueryClient,
	input: Parameters<typeof recordLearningInteraction>[1],
) {
	try {
		return await recordLearningInteraction(db, input);
	} catch (error) {
		if (error instanceof LearningFeedbackIdempotencyConflictError)
			throw createError(
				ErrorCodes.CONFLICT,
				"This decision was already recorded by another caller",
			);
		throw error;
	}
}

export async function recordAgentDecision(
	context: JournalContext,
	orgId: string,
	input: RecordAgentDecisionInput,
	now = new Date(),
): Promise<RecordAgentDecisionResult> {
	const actor = await journalActor(context, orgId);
	const config = (await getDecisionLearningConfig(context.db, orgId))
		.agentDecisions;
	const occurredAt = decisionTime(input.occurredAt, now);
	const recent = await countAgentDecisionsRecordedSince(context.db, {
		organizationId: orgId,
		agentSession: input.agentSession,
		since: new Date(now.getTime() - 3_600_000).toISOString(),
	});
	if (recent >= config.perSessionHourlyLimit)
		throw createError(
			ErrorCodes.TOO_MANY_REQUESTS,
			`This Agent-Session already recorded ${recent} decisions in the last hour; record the decisions that matter, not every step`,
		);
	const [work, prior] = await Promise.all([
		input.workItemId
			? getWorkItemById(context.db, input.workItemId, orgId)
			: Promise.resolve(null),
		input.priorDecisionId
			? getAgentDecisionEvent(context.db, {
					organizationId: orgId,
					decisionId: input.priorDecisionId,
				})
			: Promise.resolve(null),
	]);
	if (input.workItemId && !work)
		throw createError(ErrorCodes.NOT_FOUND, "Work item not found");
	if (input.priorDecisionId && !prior)
		throw createError(ErrorCodes.NOT_FOUND, "Earlier decision not found");

	const name = agentDisplayName(input);
	const harness = agentSessionHarness(input.agentSession);
	const classId = agentDecisionClassId(name, input.decisionClass);
	const envelope = agentDecisionEnvelope(input, classId);
	const needsPerson = agentDecisionNeedsPerson(input);
	const askable = agentDecisionAskable(
		{ needsPerson, confidence: input.confidence },
		config,
	);
	const chosen = input.options.find((option) => option.id === input.chosen)!;
	const { event, duplicate } = await recordOnce(context.db, {
		organizationId: orgId,
		actorType: actor.actorType,
		actorId: actor.actorId,
		tediId: actor.actorType === "tedi" ? actor.actorId : null,
		clientEventId: await observedLearningEventId(
			"agent-decision",
			input.agentSession,
			input.decisionClass,
			input.question,
			input.chosen,
			occurredAt.slice(0, 16),
		),
		signalClass: "governance",
		eventKind: "decided",
		scopeKind: "organization",
		scopeId: orgId,
		issueKey: classId,
		surface: AGENT_DECISION_SURFACE,
		targetType: work ? "work_item" : null,
		targetId: work?.id ?? null,
		threadId: input.agentSession,
		runId: null,
		occurredAt,
		metadata: toJsonRecord({
			schema: AGENT_DECISION_SCHEMA,
			classId,
			decisionClass: input.decisionClass,
			agent: { name, harness, session: input.agentSession },
			question: input.question,
			options: input.options,
			chosen: input.chosen,
			reason: input.reason,
			reversibility: input.reversibility,
			protectedEffects: input.protectedEffects,
			tasteOrStrategy: input.tasteOrStrategy,
			confidence: input.confidence,
			needsPerson,
			workItemId: work?.id ?? null,
			projectId: work?.projectId ?? null,
			outputId: input.outputId ?? null,
			commitShas: input.commitShas,
			priorDecisionId: input.priorDecisionId ?? null,
			priorRelation: input.priorDecisionId ? input.priorRelation : null,
			approvalRef: input.approvalRef ?? null,
			decision: envelope,
		}),
	});

	type Link = Omit<DecisionEdgeInput, "from" | "source">;
	const links: Link[] = [
		{
			kind: "decided_by",
			to: { kind: "agent", id: slug(name) },
			note: `${name} (${harness})`,
		},
	];
	if (work)
		links.push({
			kind: "about",
			to: { kind: "work_item", id: work.id },
			note: work.title,
		});
	if (input.outputId)
		links.push({ kind: "about", to: { kind: "output", id: input.outputId } });
	if (prior)
		links.push({
			kind: input.priorRelation,
			to: { kind: "decision", id: prior.id },
			note: String(prior.metadata?.question ?? "").slice(0, 280) || null,
		});
	for (const sha of input.commitShas)
		links.push({
			kind: "evidence",
			to: { kind: "commit", id: sha },
			note: `commit ${sha.slice(0, 10)}`,
		});
	const edges: DecisionEdgeInput[] = links.map((link) => ({
		...link,
		from: { kind: "decision", id: event.id },
		source: EDGE_SOURCE,
		occurredAt,
		evidenceRef: `learning_event:${event.id}`,
	}));
	const { written } = await upsertDecisionEdges(context.db, orgId, edges);
	return {
		decisionId: event.id,
		duplicate,
		classId,
		needsPerson,
		askable,
		edgesWritten: written,
		notice: needsPerson
			? input.approvalRef
				? "Recorded with its approval reference."
				: `Recorded as context only. ${chosen.label} touches something that needs a person: ask through an approval before acting, if you have not.`
			: null,
	};
}

export async function recordAgentDecisionOutcome(
	context: JournalContext,
	orgId: string,
	input: RecordAgentDecisionOutcomeInput,
	now = new Date(),
) {
	const actor = await journalActor(context, orgId);
	const decision = await getAgentDecisionEvent(context.db, {
		organizationId: orgId,
		decisionId: input.decisionId,
	});
	if (!decision)
		throw createError(ErrorCodes.NOT_FOUND, "Agent decision not found");
	const occurredAt = decisionTime(input.occurredAt, now);
	const meta = decision.metadata ?? {};
	const classId = decision.issueKey ?? String(meta.classId ?? "agent:unknown");
	const decisionClass = String(meta.decisionClass ?? "general");
	const agent = (meta.agent ?? {}) as Record<string, unknown>;
	const wrong = input.outcome !== "worked";
	const correction = wrong && input.by === "person";
	const { event, duplicate } = await recordOnce(context.db, {
		organizationId: orgId,
		actorType: actor.actorType,
		actorId: actor.actorId,
		tediId: actor.actorType === "tedi" ? actor.actorId : null,
		clientEventId: await observedLearningEventId(
			"agent-decision-outcome",
			decision.id,
			input.outcome,
			input.by,
			input.evidence,
		),
		signalClass: "governance",
		eventKind: AGENT_DECISION_OUTCOME_EVENT_KIND[input.outcome],
		scopeKind: "organization",
		scopeId: orgId,
		issueKey: classId,
		surface: AGENT_DECISION_SURFACE,
		targetType: AGENT_DECISION_TARGET_TYPE,
		targetId: decision.id,
		threadId: decision.threadId,
		runId: null,
		occurredAt,
		metadata: toJsonRecord({
			schema: AGENT_DECISION_OUTCOME_SCHEMA,
			outcome: input.outcome,
			by: input.by,
			correction,
			evidence: input.evidence,
			commitShas: input.commitShas,
			classId,
		}),
	});
	let mistakeRecorded = false;
	if (wrong) {
		const mistake = await recordOnce(context.db, {
			organizationId: orgId,
			actorType: "service",
			actorId: JOURNAL_PRODUCER,
			tediId: null,
			clientEventId: `agent-decision-mistake:${decision.id}`,
			signalClass: "quality",
			eventKind: "undone",
			scopeKind: "organization",
			scopeId: orgId,
			issueKey: `agent-mistake:${slug(decisionClass, 64)}`,
			surface: AGENT_MISTAKE_SURFACE,
			targetType: AGENT_DECISION_TARGET_TYPE,
			targetId: decision.id,
			threadId: null,
			runId: null,
			occurredAt,
			metadata: toJsonRecord({
				title: `${input.outcome === "reverted" ? "Undone" : "Partly changed"} agent decision: ${String(meta.question ?? "").slice(0, 160)}`,
				harness: agent.harness ?? null,
				agentSession: decision.threadId,
				commitSha: input.commitShas[0] ?? null,
				correction,
			}),
		});
		mistakeRecorded = !mistake.duplicate;
	}
	if (input.commitShas.length)
		await upsertDecisionEdges(
			context.db,
			orgId,
			input.commitShas.map((sha) => ({
				kind: "evidence",
				from: { kind: "decision", id: decision.id },
				to: { kind: "commit", id: sha },
				source: `${EDGE_SOURCE}_outcome`,
				note: `${input.outcome}: commit ${sha.slice(0, 10)}`,
				occurredAt,
				evidenceRef: `learning_event:${event.id}`,
			})),
		);
	return {
		decisionId: decision.id,
		outcomeEventId: event.id,
		duplicate,
		correction,
		mistakeRecorded,
	};
}
