import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import type { DbClient } from "@tedix/db/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tedix/db/queries/memory-graph/rules", () => ({
	listRuleMiningGuards: vi.fn(async () => []),
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	listLearningInteractionsForReflection: vi.fn(),
	recordLearningInteraction: vi.fn(),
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
	invalidateFact: vi.fn(async () => undefined),
}));
vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	createFactOnce: vi.fn(async () => ({})),
	findCurrentFactsByTopicKey: vi.fn(async () => []),
	findFactBySourceHash: vi.fn(async () => undefined),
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

import { listLearningInteractionsForReflection } from "@tedix/db/queries/learning-interactions";
import {
	createFactOnce,
	findCurrentFactsByTopicKey,
} from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { Tedi } from "@tedix/db/schema/tedis";
import { buildDecisionLessons } from "./learning-feed-lessons";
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
	vi.mocked(listLearningInteractionsForReflection).mockImplementation(
		async (_db, input) =>
			input.surfaces.includes("decision_capture") ? decisions : [],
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
	it("stops distilling and writing lessons when the fact change budget is exhausted", async () => {
		mockDecisions(
			event("e1"),
			event("e2"),
			event("e3", { topic: "release" }),
			event("e4", { topic: "release" }),
		);
		vi.mocked(createFactOnce).mockRejectedValueOnce(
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

		expect(listLearningInteractionsForReflection).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ organizationId: "org-1" }),
		);

		expect(findCurrentFactsByTopicKey).toHaveBeenCalledExactlyOnceWith(
			db,
			{ organizationId: "org-1" },
			expect.any(String),
		);
		expect(route).not.toHaveBeenCalled();
		expect(createFactOnce).toHaveBeenCalledOnce();
		expect(vi.mocked(createFactOnce).mock.calls[0]![1]).toMatchObject({
			organizationId: "org-1",
			tediId: null,
			metadata: { learningFeed: { evidenceEventIds: ["e4", "e1"] } },
		});
	});

	it("learns team lessons only from decisions Tedix recorded itself", async () => {
		const sent = (id: string) => {
			const row = event(id);
			return {
				...row,
				metadata: {
					...row.metadata,
					serverObserved: false,
				} as LearningInteractionEventRow["metadata"],
			};
		};
		mockDecisions(sent("e1"), sent("e4"));
		await mineLearningFeed(db, { orgId: "org-1" });

		expect(createFactOnce).not.toHaveBeenCalled();
	});

	it("does not write a second lesson for decisions already covered by an active lesson", async () => {
		mockDecisions(event("e1"), event("e4"));
		await mineLearningFeed(db, { orgId: "org-1" });

		const savedLesson = vi.mocked(createFactOnce).mock.calls[0]![1];
		vi.mocked(findCurrentFactsByTopicKey).mockResolvedValue([
			savedLesson as Awaited<ReturnType<typeof createFactOnce>>,
		]);
		await mineLearningFeed(db, { orgId: "org-1" });

		expect(createFactOnce).toHaveBeenCalledOnce();
	});

	it("keeps the quoted lesson and evidence when every distilled rule lacks sources", async () => {
		mockDecisions(event("e1"), event("e4"));
		await mineLearningFeed(db, {
			orgId: "org-1",
			distill: async () => [{ rule: "Unsupported rule", sources: [] }],
		});

		expect(createFactOnce).toHaveBeenCalledOnce();
		expect(vi.mocked(createFactOnce).mock.calls[0]![1]).toMatchObject({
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

		const fact = vi.mocked(createFactOnce).mock.calls[0]![1];
		expect(fact.content).toContain("Wait until Monday to deploy");
		expect(fact.content).not.toContain("Unsupported rule");
		expect(fact.metadata).toMatchObject({
			learningFeed: { evidenceEventIds: ["e1"] },
		});
	});
});
