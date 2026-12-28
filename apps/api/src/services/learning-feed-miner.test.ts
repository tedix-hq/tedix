import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import type { DbClient } from "@tedix/db/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tedix/db/queries/memory-graph/rules", () => ({
	listRuleMiningGuards: vi.fn(async () => []),
	readTeamRuleDecisions: vi.fn(async () => "none"),
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	listLearningInteractionsForReflection: vi.fn(async () => []),
	listTeamDecisionsForReflection: vi.fn(),
	recordLearningInteractionsBatch: vi.fn(),
}));
vi.mock("@tedix/db/queries/learning-feedback", async (importActual) => {
	const actual =
		await importActual<typeof import("@tedix/db/queries/learning-feedback")>();
	return {
		summarizeRecurringLearningIssues: actual.summarizeRecurringLearningIssues,
		proposeLearningImprovement: vi.fn(),
		listLearningImprovementProposals: vi.fn(async () => []),
	};
});
vi.mock("@tedix/db/queries/memory-graph/domains", () => ({
	getOrCreateDomain: vi.fn(async () => ({ id: "domain-ops" })),
}));
vi.mock("@tedix/db/queries/memory-graph/edges", () => ({
	createEdge: vi.fn(async () => ({})),
}));
vi.mock("@tedix/db/queries/memory-graph/fact-lifecycle", () => ({
	invalidateFact: vi.fn(async () => true),
}));
vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	replaceUnreviewedFacts: vi.fn(async () => ({})),
	closeUnreviewedFact: vi.fn(async () => true),
	listWaitingCopies: vi.fn(async () => []),
	findCurrentFactsByTopicKey: vi.fn(async () => []),
	findFactBySourceHash: vi.fn(async () => undefined),
	getFactsByIds: vi.fn(async () => []),
	updateFact: vi.fn(async () => undefined),
}));
vi.mock("@tedix/db/queries/memory-graph/agent-lesson-evidence", () => ({
	decisionLessonEvidence: vi.fn(async (_db, _org, ids: string[]) => ({
		version: 1,
		sources: ids.map((id) => ({
			kind: "decision",
			id,
			quote: "Standing fixture decision",
		})),
		supportCount: ids.length,
		state: "live",
	})),
}));
vi.mock("@tedix/db/queries/memory-graph/learning-feed-lessons", () => ({
	listArchivedLearningFeedLessons: vi.fn(async () => []),
	listStaleLearningFeedLessons: vi.fn(async () => []),
}));
vi.mock("@tedix/db/queries/tedi-roster", () => ({
	getTedisByOrganization: vi.fn(async () => []),
}));
vi.mock("@tedix/db/queries/work-items/activity", () => ({
	listWorkActivity: vi.fn(async () => ({ events: [], truncated: false })),
}));
vi.mock("@tedix/db/queries/read-marks", () => ({
	getReadMarkDates: vi.fn(async () => new Map<string, string>()),
	unusedReportNote: vi.fn((window: string) => `note:${window}`),
}));

import {
	listTeamDecisionsForReflection,
	recordLearningInteractionsBatch,
} from "@tedix/db/queries/learning-interactions";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import { learningInteractionEvents } from "@tedix/db/schema-pg/tables/evaluations";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import {
	findCurrentFactsByTopicKey,
	replaceUnreviewedFacts,
} from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { Tedi } from "@tedix/db/schema/tedis";
import {
	answeredInTedixOs,
	buildDecisionLessons,
} from "./learning-feed-lessons";
import { mineLearningFeed } from "./learning-feed-miner";
import { type LessonRouter, routeCandidates } from "./learning-feed-routing";

const db = {} as DbClient;
const decisionAnswer = "Never deploy on Fridays; wait for Monday morning.";

function event(
	id: string,
	over: Partial<LearningInteractionEventRow> & { topic?: string } = {},
): LearningInteractionEventRow {
	const { topic = "deploy", ...rest } = over;
	return {
		id,
		organizationId: "org-1",
		actorType: "user",
		actorId: "user-1",
		tediId: null,
		clientEventId: `decision-capture:${id}`,
		signalClass: "quality",
		eventKind: "answered",
		scopeKind: "organization",
		scopeId: "org-1",
		issueKey: `decision:acme:claude-code:${topic}`,
		surface: "decision_capture",
		targetType: "work_interaction",
		targetId: `req-${id}`,
		threadId: null,
		runId: null,
		metadata: {
			scope: { repo: "acme", harness: "claude-code", topic },
			question: { subject: "s", tail: "Deploy now?" },
			answer: decisionAnswer,
			replyClass: "redirect",
			draft: null,
			serverObserved: true,
			answeredInTedixOs: true,
		} as LearningInteractionEventRow["metadata"],
		occurredAt: `2026-10-0${id.slice(-1)}T10:00:00.000Z`,
		createdAt: "2026-10-07T10:00:00.000Z",
		...rest,
	};
}

const personal = (userId: string) => ({
	actorId: userId,
	scopeKind: "personal" as const,
	scopeId: userId,
});

function mockDecisions(...decisions: LearningInteractionEventRow[]) {
	vi.mocked(listTeamDecisionsForReflection).mockImplementation(
		async (_db, input) =>
			decisions.filter(
				(row) => answeredInTedixOs(row) === input.answeredInTedixOs,
			),
	);
}

beforeEach(() => vi.resetAllMocks());

describe("buildDecisionLessons", () => {
	it("keeps each user's decisions in their own lesson", () => {
		const lessons = buildDecisionLessons([
			event("e1", personal("user-1")),
			event("e2", personal("user-1")),
			event("e3", personal("user-2")),
			event("e4", personal("user-2")),
		]);
		expect(
			lessons.map((l) => [
				l.metadata.ownerUserId,
				l.metadata.learnedFromUserIds,
				l.metadata.evidenceEventIds,
			]),
		).toEqual([
			["user-1", ["user-1"], ["e2", "e1"]],
			["user-2", ["user-2"], ["e4", "e3"]],
		]);
	});
});

function tedi(id: string, over: Partial<Tedi> = {}): Tedi {
	return {
		id,
		organizationId: "org-1",
		scope: "organization",
		ownerUserId: null,
		retiredAt: null,
		name: id,
		slug: id,
		displayName: null,
		tags: null,
		personality: null,
		...over,
	} as Tedi;
}

describe("routing", () => {
	it("offers live shared tedis and only the lesson owner's personal tedi", () => {
		const candidates = routeCandidates(
			[
				tedi("shared"),
				tedi("retired", { retiredAt: "2026-10-01" }),
				tedi("mine", { scope: "personal", ownerUserId: "user-1" }),
				tedi("theirs", { scope: "personal", ownerUserId: "user-2" }),
			],
			"org-1",
			"user-1",
		);
		expect(candidates.map((t) => t.id)).toEqual(["shared", "mine"]);
	});
});

describe("mineLearningFeed", () => {
	it("records later Work fixes when an event ID already exists", async () => {
		const { db: coreDb } = await migratedCoreFixture();
		const orgId = "org-1";
		await seedCoreOrganizations(coreDb, orgId);
		const createdAt = "2026-12-14T10:00:00.000Z";
		await coreDb.insert(learningInteractionEvents).values({
			organizationId: orgId,
			clientEventId: "work-fix:older-fix",
			actorType: "service",
			eventKind: "undone",
			scopeKind: "organization",
			scopeId: orgId,
			surface: "legacy",
			occurredAt: createdAt,
		});
		const actual = await vi.importActual<
			typeof import("@tedix/db/queries/learning-interactions")
		>("@tedix/db/queries/learning-interactions");
		vi.mocked(recordLearningInteractionsBatch).mockImplementation(
			actual.recordLearningInteractionsBatch,
		);
		vi.mocked(listWorkActivity).mockResolvedValueOnce({
			events: ["older-fix", "newer-fix"].map((id) => ({
				id,
				workItemId: id,
				workItemTitle: "Fix: repair the imports",
				workItemKind: "coding" as const,
				workItemStatus: "completed" as const,
				eventType: "work.completed",
				authorType: "user",
				authorId: null,
				agentSession: null,
				agentHarness: null,
				settlement: null,
				body: "",
				createdAt,
			})),
			truncated: false,
			nextCursor: null,
		});

		mockDecisions();
		const result = await mineLearningFeed(coreDb, { orgId });
		expect(result.mistakeEventsRecorded).toBe(1);
		const events = await coreDb.select().from(learningInteractionEvents);
		expect(events).toHaveLength(2);
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					clientEventId: "work-fix:older-fix",
					surface: "legacy",
				}),
				expect.objectContaining({
					clientEventId: "work-fix:newer-fix",
					surface: "work_fix",
				}),
			]),
		);
	});

	it("stops distilling and writing lessons when the fact change budget is exhausted", async () => {
		mockDecisions(
			event("e1"),
			event("e2"),
			event("e3", { topic: "release" }),
			event("e4", { topic: "release" }),
		);
		vi.mocked(replaceUnreviewedFacts).mockRejectedValueOnce(
			new FactChangeBudgetExceeded("org-1"),
		);
		const distill = vi.fn(async () => null);

		const result = await mineLearningFeed(db, { orgId: "org-1", distill });

		expect(result).toMatchObject({ budgetHit: true, factsWritten: 0 });
		expect(distill).toHaveBeenCalledTimes(1);
	});

	it("never mixes organizations", async () => {
		mockDecisions(
			event("e1"),
			event("e4"),
			event("e2", { organizationId: "org-2", scopeId: "org-2" }),
		);
		vi.mocked(getTedisByOrganization).mockResolvedValue([
			tedi("tedi-other", { organizationId: "org-2" }),
		]);
		const route = vi.fn<LessonRouter>();
		await mineLearningFeed(db, { orgId: "org-1", route });

		expect(listTeamDecisionsForReflection).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ organizationId: "org-1" }),
		);

		expect(findCurrentFactsByTopicKey).toHaveBeenCalledExactlyOnceWith(
			db,
			{ organizationId: "org-1" },
			expect.any(String),
		);
		expect(route).not.toHaveBeenCalled();
		expect(replaceUnreviewedFacts).toHaveBeenCalledOnce();
		expect(vi.mocked(replaceUnreviewedFacts).mock.calls[0]![2]).toMatchObject({
			organizationId: "org-1",
			tediId: null,
			metadata: { learningFeed: { evidenceEventIds: ["e4", "e1"] } },
		});
	});

	it("never lets other answers into, or in place of, a lesson from a person's answers", async () => {
		const other = (id: string) => {
			const row = event(id);
			return {
				...row,
				metadata: {
					...row.metadata,
					answer: "Ask the release lead before any database change.",
					answeredInTedixOs: false,
				},
			};
		};
		mockDecisions(other("e2"), other("e3"), event("e1"), event("e4"));
		const route = vi.fn<LessonRouter>();
		vi.mocked(getTedisByOrganization).mockResolvedValue([tedi("shared")]);
		await mineLearningFeed(db, { orgId: "org-1", route });

		expect(
			vi
				.mocked(replaceUnreviewedFacts)
				.mock.calls.map(([, , fact]) => [
					fact.reviewStatus,
					(fact.metadata?.learningFeed as { evidenceEventIds: string[] })
						.evidenceEventIds,
				]),
		).toEqual([
			["confirmed", ["e4", "e1"]],
			["pending", ["e3", "e2"]],
		]);
		// A tedi's private lesson could not be approved, so a waiting one has none.
		expect(route).toHaveBeenCalledOnce();
	});

	it("does not write a second lesson for decisions already covered by an active lesson", async () => {
		mockDecisions(event("e1"), event("e4"));
		await mineLearningFeed(db, { orgId: "org-1" });

		const savedLesson = vi.mocked(replaceUnreviewedFacts).mock.calls[0]![2];
		vi.mocked(findCurrentFactsByTopicKey).mockResolvedValue([
			savedLesson as Awaited<ReturnType<typeof replaceUnreviewedFacts>>,
		]);
		await mineLearningFeed(db, { orgId: "org-1" });

		expect(replaceUnreviewedFacts).toHaveBeenCalledOnce();
	});

	it("keeps the quoted lesson and evidence when every distilled rule lacks sources", async () => {
		mockDecisions(event("e1"), event("e4"));
		await mineLearningFeed(db, {
			orgId: "org-1",
			distill: async () => [{ rule: "Unsupported rule", sources: [] }],
		});

		expect(replaceUnreviewedFacts).toHaveBeenCalledOnce();
		expect(vi.mocked(replaceUnreviewedFacts).mock.calls[0]![2]).toMatchObject({
			content: expect.stringContaining(decisionAnswer),
			metadata: { learningFeed: { evidenceEventIds: ["e4", "e1"] } },
		});
	});

	it("keeps only sourced rules and their evidence when distillation returns both", async () => {
		mockDecisions(event("e1"), event("e4"));

		await mineLearningFeed(db, {
			orgId: "org-1",
			distill: async ({ replies }) => [
				{ rule: "Unsupported rule", sources: [] },
				{ rule: "Wait until Monday to deploy", sources: [replies![0]!] },
			],
		});

		const fact = vi.mocked(replaceUnreviewedFacts).mock.calls[0]![2];
		expect(fact.content).toContain("Wait until Monday to deploy");
		expect(fact.content).not.toContain("Unsupported rule");
		expect(fact.metadata).toMatchObject({
			learningFeed: { evidenceEventIds: ["e1"] },
		});
	});
});
