import type { LearningInteractionEventRow } from "@tedix/db/schema/learning-feedback";
import type { DbClient } from "@tedix/db/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { listRuleMiningGuards } from "@tedix/db/queries/memory-graph/rules";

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
		listLearningImprovementProposals: vi.fn(),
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
	createFact: vi.fn(async () => ({})),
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

import { listLearningImprovementProposals } from "@tedix/db/queries/learning-feedback";
import { listLearningInteractionsForReflection } from "@tedix/db/queries/learning-interactions";
import {
	listArchivedLearningFeedLessons,
	listStaleLearningFeedLessons,
} from "@tedix/db/queries/memory-graph/learning-feed-lessons";
import {
	createFact,
	findCurrentFactsByTopicKey,
	findFactBySourceHash,
} from "@tedix/db/queries/memory-graph/facts";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import type { Tedi } from "@tedix/db/schema/tedis";
import { buildDecisionLessons } from "./learning-feed-lessons";
import { mineLearningFeed } from "./learning-feed-miner";
import { type LessonRouter, routeCandidates } from "./learning-feed-routing";

const db = {} as DbClient;

function event(
	id: string,
	over: Partial<LearningInteractionEventRow> & {
		meta?: Record<string, unknown>;
	} = {},
): LearningInteractionEventRow {
	const { meta, ...rest } = over;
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
		issueKey: "decision:acme:claude-code:deploy",
		surface: "decision_capture",
		targetType: "work_interaction",
		targetId: `req-${id}`,
		threadId: null,
		runId: null,
		metadata: {
			scope: { repo: "acme", harness: "claude-code", topic: "deploy" },
			question: { subject: "s", tail: "Deploy now?" },
			answer: "Never deploy on Fridays; wait for Monday morning.",
			replyClass: "redirect",
			draft: null,
			...meta,
		} as LearningInteractionEventRow["metadata"],
		occurredAt: `2026-10-0${id.slice(-1)}T10:00:00.000Z`,
		createdAt: "2026-10-07T10:00:00.000Z",
		...rest,
	};
}

const personal = (userId: string) => ({
	scopeKind: "personal" as const,
	scopeId: userId,
});

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(listRuleMiningGuards).mockResolvedValue([]);
	vi.mocked(findCurrentFactsByTopicKey).mockResolvedValue([]);
	vi.mocked(findFactBySourceHash).mockResolvedValue(undefined);
	vi.mocked(getTedisByOrganization).mockResolvedValue([]);
	vi.mocked(listStaleLearningFeedLessons).mockResolvedValue([]);
	vi.mocked(listArchivedLearningFeedLessons).mockResolvedValue([]);
	vi.mocked(listLearningImprovementProposals).mockResolvedValue([]);
	vi.mocked(listWorkActivity).mockResolvedValue({
		events: [],
		truncated: false,
	});
});

describe("buildDecisionLessons", () => {
	it("keeps each user's decisions in their own lesson", () => {
		const lessons = buildDecisionLessons([
			event("e1", personal("user-1")),
			event("e2", personal("user-1")),
			event("e3", { ...personal("user-2"), actorId: "user-2" }),
			event("e4", { ...personal("user-2"), actorId: "user-2" }),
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
	it("offers only this organization's live shared tedis and the owner's own", () => {
		const candidates = routeCandidates(
			[
				tedi("shared"),
				tedi("other-org", { organizationId: "org-2" }),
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
		const release = {
			meta: {
				scope: { repo: "acme", harness: "claude-code", topic: "release" },
			},
		};
		vi.mocked(listLearningInteractionsForReflection).mockImplementation(
			async (_db, input) =>
				input.surfaces[0] === "decision_capture"
					? [
							event("e1"),
							event("e2"),
							event("e3", release),
							event("e4", release),
						]
					: [],
		);
		vi.mocked(createFact).mockRejectedValueOnce(
			new FactChangeBudgetExceeded("org-1"),
		);
		const distill = vi.fn(async () => null);

		const result = await mineLearningFeed(db, { orgId: "org-1", distill });

		expect(result).toMatchObject({ budgetHit: true, factsWritten: 0 });
		expect(distill).toHaveBeenCalledTimes(1);
		expect(createFact).toHaveBeenCalledTimes(1);
	});

	it("never mixes organizations", async () => {
		vi.mocked(listLearningInteractionsForReflection).mockImplementation(
			async (_db, input) =>
				input.surfaces[0] === "decision_capture"
					? [
							event("e1"),
							event("e2", { organizationId: "org-2" }),
							event("e3", { organizationId: "org-2" }),
						]
					: [],
		);
		vi.mocked(getTedisByOrganization).mockResolvedValue([
			tedi("tedi-other", { organizationId: "org-2" }),
		]);
		const route = vi.fn<LessonRouter>();
		const result = await mineLearningFeed(db, { orgId: "org-1", route });
		// Only org-1's single decision remains, which alone teaches nothing.
		expect(result.decisionEventsScanned).toBe(1);
		expect(createFact).not.toHaveBeenCalled();
		expect(listLearningInteractionsForReflection).toHaveBeenCalledWith(
			db,
			expect.objectContaining({ organizationId: "org-1" }),
		);

		vi.mocked(listLearningInteractionsForReflection).mockImplementation(
			async (_db, input) =>
				input.surfaces[0] === "decision_capture"
					? [event("e1"), event("e4"), event("e2", { organizationId: "org-2" })]
					: [],
		);
		await mineLearningFeed(db, { orgId: "org-1", route });
		// A foreign tedi is never offered, so nothing is routed.
		expect(route).not.toHaveBeenCalled();
		const fact = vi.mocked(createFact).mock.calls[0]![1];
		expect(fact).toMatchObject({ organizationId: "org-1", tediId: null });
		expect(fact.metadata).toMatchObject({
			learningFeed: { evidenceEventIds: ["e4", "e1"] },
		});
		for (const call of vi.mocked(findCurrentFactsByTopicKey).mock.calls)
			expect(call[1]).toEqual({ organizationId: "org-1" });
	});

	it("keeps the quoted lesson and evidence when every distilled rule lacks sources", async () => {
		const decisions = [event("e1"), event("e4")];
		vi.mocked(listLearningInteractionsForReflection).mockImplementation(
			async (_db, input) =>
				input.surfaces[0] === "decision_capture" ? decisions : [],
		);
		const [quoted] = buildDecisionLessons(decisions);

		await mineLearningFeed(db, {
			orgId: "org-1",
			distill: async () => [{ rule: "Unsupported rule", sources: [] }],
		});

		expect(createFact).toHaveBeenCalledOnce();
		expect(vi.mocked(createFact).mock.calls[0]![1]).toMatchObject({
			content: quoted!.content,
			source: "learning-feed:decision:org-1:e4",
			metadata: { learningFeed: { evidenceEventIds: ["e4", "e1"] } },
		});
	});

	it("keeps only sourced rules and their evidence when distillation returns both", async () => {
		vi.mocked(listLearningInteractionsForReflection).mockImplementation(
			async (_db, input) =>
				input.surfaces[0] === "decision_capture"
					? [event("e1"), event("e4")]
					: [],
		);

		await mineLearningFeed(db, {
			orgId: "org-1",
			distill: async ({ replies }) => [
				{ rule: "Unsupported rule", sources: [] },
				{ rule: "Wait until Monday to deploy", sources: [replies![0]!] },
			],
		});

		const fact = vi.mocked(createFact).mock.calls[0]![1];
		expect(fact.content).toContain("Wait until Monday to deploy");
		expect(fact.content).not.toContain("Unsupported rule");
		expect(fact).toMatchObject({
			source: "learning-feed:decision:org-1:e1",
			metadata: { learningFeed: { evidenceEventIds: ["e1"] } },
		});
	});
});
