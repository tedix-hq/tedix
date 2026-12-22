import { and, desc, eq, inArray, ne, or } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import type { LearningInteractionEventRow } from "../schema/learning-feedback";
import {
	type LearningFeedbackAttributionRow,
	type LearningImprovementProposalRow,
	learningImprovementProposals as d1LearningImprovementProposals,
} from "../schema/learning-feedback-measurements";
import { LearningFeedbackIdempotencyConflictError } from "./learning-feedback-errors";
import { listLearningInteractions } from "./learning-interactions";

type LearningImprovementStatus = LearningImprovementProposalRow["status"];
type LearningInteractionKind = LearningInteractionEventRow["eventKind"];
type LearningPromotionRoute = LearningImprovementProposalRow["promotionRoute"];
type LearningScopeKind = LearningInteractionEventRow["scopeKind"];
type LearningSubjectKind = LearningFeedbackAttributionRow["subjectKind"];

export type RecurringLearningIssueResult = {
	issueKey: string;
	tediId: string | null;
	scopeKind: LearningScopeKind;
	scopeId: string;
	occurrenceCount: number;
	negativeCount: number;
	acceptedCount: number;
	uniqueActorCount: number;
	uniqueRunCount: number;
	eventKinds: Record<string, number>;
	evidenceEventIds: string[];
	firstOccurredAt: string;
	lastOccurredAt: string;
	eligible: boolean;
};

const NEGATIVE_INTERACTION_KINDS = new Set<LearningInteractionKind>([
	"edited",
	"ignored",
	"rejected",
	"retried",
	"undone",
	"manually_replaced",
	"completed_elsewhere",
]);

function promotionRouteForSubject(
	subjectKind: LearningSubjectKind,
): LearningPromotionRoute {
	switch (subjectKind) {
		case "memory_fact":
			return "memory_fact_governance";
		case "directive":
			return "directive_governance";
		case "skill":
			return "skill_workshop";
		case "harness_version":
			return "harness_promotion";
		case "workflow":
			return "workflow_improvement";
	}
}

export function summarizeRecurringLearningIssues(input: {
	events: LearningInteractionEventRow[];
	minimumOccurrences: number;
	limit: number;
}): RecurringLearningIssueResult[] {
	const groups = new Map<
		string,
		{
			issueKey: string;
			tediId: string | null;
			scopeKind: LearningScopeKind;
			scopeId: string;
			events: LearningInteractionEventRow[];
		}
	>();
	for (const event of input.events) {
		if (!event.issueKey) continue;
		const key = JSON.stringify([
			event.tediId,
			event.scopeKind,
			event.scopeId,
			event.issueKey,
		]);
		const group = groups.get(key) ?? {
			issueKey: event.issueKey,
			tediId: event.tediId,
			scopeKind: event.scopeKind,
			scopeId: event.scopeId,
			events: [],
		};
		group.events.push(event);
		groups.set(key, group);
	}

	return [...groups.values()]
		.map((group): RecurringLearningIssueResult => {
			const ordered = group.events.sort((a, b) =>
				a.occurredAt.localeCompare(b.occurredAt),
			);
			const eventKinds: Record<string, number> = {};
			let negativeCount = 0;
			for (const event of ordered) {
				eventKinds[event.eventKind] = (eventKinds[event.eventKind] ?? 0) + 1;
				if (
					event.signalClass === "quality" &&
					NEGATIVE_INTERACTION_KINDS.has(event.eventKind)
				)
					negativeCount++;
			}
			return {
				issueKey: group.issueKey,
				tediId: group.tediId,
				scopeKind: group.scopeKind,
				scopeId: group.scopeId,
				occurrenceCount: ordered.length,
				negativeCount,
				acceptedCount: eventKinds.accepted ?? 0,
				uniqueActorCount: new Set(
					ordered.map((event) => `${event.actorType}:${event.actorId ?? ""}`),
				).size,
				uniqueRunCount: new Set(
					ordered.map((event) => event.runId).filter(Boolean),
				).size,
				eventKinds,
				evidenceEventIds: ordered
					.filter(
						(event) =>
							event.signalClass === "quality" &&
							NEGATIVE_INTERACTION_KINDS.has(event.eventKind),
					)
					.slice(-50)
					.map((event) => event.id),
				firstOccurredAt: ordered[0]!.occurredAt,
				lastOccurredAt: ordered.at(-1)!.occurredAt,
				eligible: negativeCount >= input.minimumOccurrences,
			};
		})
		.sort(
			(a, b) =>
				Number(b.eligible) - Number(a.eligible) ||
				b.negativeCount - a.negativeCount ||
				b.lastOccurredAt.localeCompare(a.lastOccurredAt),
		)
		.slice(0, input.limit);
}

export async function analyzeRecurringLearningIssues(
	db: DbClient,
	input: {
		organizationId: string;
		tediId?: string;
		scopeKind?: LearningScopeKind;
		scopeId?: string;
		since?: string;
		until?: string;
		minimumOccurrences: number;
		personalScopeId?: string | null;
		limit: number;
	},
): Promise<RecurringLearningIssueResult[]> {
	const events = await listLearningInteractions(db, {
		organizationId: input.organizationId,
		tediId: input.tediId,
		scopeKind: input.scopeKind,
		scopeId: input.scopeId,
		since: input.since,
		until: input.until,
		personalScopeId: input.personalScopeId,
		// Events without an issue key never form an issue; without this, a
		// busy keyless producer (lesson delivery) crowds the window out.
		withIssueKey: true,
		limit: 200,
	});
	return summarizeRecurringLearningIssues({
		events,
		minimumOccurrences: input.minimumOccurrences,
		limit: input.limit,
	});
}

export async function proposeLearningImprovement(
	db: DbClient,
	input: {
		organizationId: string;
		clientProposalId: string;
		tediId: string | null;
		scopeKind: LearningScopeKind;
		scopeId: string;
		issueKey: string;
		subjectKind: LearningSubjectKind;
		subjectId: string;
		recommendation: string;
		evidenceEventIds: string[];
		proposedByType: LearningInteractionEventRow["actorType"];
		proposedById: string | null;
	},
): Promise<{ proposal: LearningImprovementProposalRow; duplicate: boolean }> {
	const learningImprovementProposals = coreTable(
		db,
		d1LearningImprovementProposals,
	);
	const values = {
		...input,
		promotionRoute: promotionRouteForSubject(input.subjectKind),
		status: "proposed" as const,
	};
	const inserted = await db
		.insert(learningImprovementProposals)
		.values(values)
		.onConflictDoNothing({
			target: [
				learningImprovementProposals.organizationId,
				learningImprovementProposals.clientProposalId,
			],
		})
		.returning();
	if (inserted[0]) {
		return { proposal: inserted[0], duplicate: false };
	}
	const existing = await db
		.select()
		.from(learningImprovementProposals)
		.where(
			and(
				eq(learningImprovementProposals.organizationId, input.organizationId),
				eq(
					learningImprovementProposals.clientProposalId,
					input.clientProposalId,
				),
			),
		)
		.limit(1);
	const row = existing[0];
	if (!row)
		throw new Error("Learning proposal conflict did not resolve to a row");
	if (
		row.tediId !== input.tediId ||
		row.scopeKind !== input.scopeKind ||
		row.scopeId !== input.scopeId ||
		row.issueKey !== input.issueKey ||
		row.subjectKind !== input.subjectKind ||
		row.subjectId !== input.subjectId ||
		row.recommendation !== input.recommendation ||
		JSON.stringify(row.evidenceEventIds) !==
			JSON.stringify(input.evidenceEventIds)
	) {
		throw new LearningFeedbackIdempotencyConflictError("proposal");
	}
	return { proposal: row, duplicate: true };
}

export async function getLearningImprovementProposal(
	db: DbClient,
	organizationId: string,
	id: string,
): Promise<LearningImprovementProposalRow | null> {
	const learningImprovementProposals = coreTable(
		db,
		d1LearningImprovementProposals,
	);
	const rows = await db
		.select()
		.from(learningImprovementProposals)
		.where(
			and(
				eq(learningImprovementProposals.organizationId, organizationId),
				eq(learningImprovementProposals.id, id),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

export async function updateLearningImprovementProposal(
	db: DbClient,
	input: {
		organizationId: string;
		id: string;
		status: LearningImprovementStatus;
		fromStatuses: LearningImprovementStatus[];
		expectedUpdatedAt: string;
		attributionId?: string | null;
		baselineMeasurementId?: string | null;
		followupMeasurementId?: string | null;
		evaluationNote?: string | null;
		reviewReason?: string | null;
		reviewedById?: string | null;
		reviewedAt?: string | null;
	},
): Promise<LearningImprovementProposalRow | null> {
	const learningImprovementProposals = coreTable(
		db,
		d1LearningImprovementProposals,
	);
	const { organizationId, id, fromStatuses, expectedUpdatedAt, ...patch } =
		input;
	const rows = await db
		.update(learningImprovementProposals)
		.set({ ...patch, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(learningImprovementProposals.organizationId, organizationId),
				eq(learningImprovementProposals.id, id),
				// bound-params: CAS guard over the closed proposal-status enum
				inArray(learningImprovementProposals.status, fromStatuses),
				eq(learningImprovementProposals.updatedAt, expectedUpdatedAt),
			),
		)
		.returning();
	return rows[0] ?? null;
}

export async function listLearningImprovementProposals(
	db: DbClient,
	input: {
		organizationId: string;
		tediId?: string;
		issueKey?: string;
		status?: LearningImprovementStatus;
		personalScopeId?: string | null;
		limit: number;
	},
): Promise<LearningImprovementProposalRow[]> {
	const learningImprovementProposals = coreTable(
		db,
		d1LearningImprovementProposals,
	);
	const conditions = [
		eq(learningImprovementProposals.organizationId, input.organizationId),
	];
	if (input.tediId) {
		conditions.push(eq(learningImprovementProposals.tediId, input.tediId));
	}
	if (input.issueKey) {
		conditions.push(eq(learningImprovementProposals.issueKey, input.issueKey));
	}
	if (input.status) {
		conditions.push(eq(learningImprovementProposals.status, input.status));
	}
	conditions.push(
		input.personalScopeId
			? or(
					ne(learningImprovementProposals.scopeKind, "personal"),
					eq(learningImprovementProposals.scopeId, input.personalScopeId),
				)!
			: ne(learningImprovementProposals.scopeKind, "personal"),
	);
	const rows = await db
		.select()
		.from(learningImprovementProposals)
		.where(and(...conditions))
		.orderBy(desc(learningImprovementProposals.updatedAt))
		.limit(input.limit);
	return rows;
}
