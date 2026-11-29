vi.mock("./lesson-evidence", () => ({ holdLessonsForCorrection: vi.fn() }));
import { beforeEach, expect, it, vi } from "vite-plus/test";
vi.mock("@tedix/db/queries/learning-feedback", () => ({
	recordLearningInteraction: vi.fn(),
	getLearningInteractionsByIds: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/agent-lessons", () => ({
	listCurrentLearningFeedLessons: vi.fn(),
	listApprovedAgentLessons: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/session-feedback", () => ({
	insertSessionFeedbackLesson: vi.fn(),
}));
import {
	getLearningInteractionsByIds,
	recordLearningInteraction,
} from "@tedix/db/queries/learning-feedback";
import {
	listCurrentLearningFeedLessons,
	listApprovedAgentLessons,
} from "@tedix/db/queries/memory-graph/agent-lessons";
import { insertSessionFeedbackLesson } from "@tedix/db/queries/memory-graph/session-feedback";
import { JevMissingRateError } from "./jev-judgment";
import { holdLessonsForCorrection } from "./lesson-evidence";
import { recordSessionFeedback } from "./session-feedback";
const scope = { organizationId: "fixture-org", ownerUserId: "fixture-user" };
const candidate = {
	text: "Never mention Meadow.",
	quote: "Never mention Meadow.",
	sessionKey: "fixture-claude-session",
	occurredAt: "2026-10-18T12:00:00Z",
	harness: "claude-code",
	repository: "github.com/fixture/meadow",
	kind: "correction" as const,
};
beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(listCurrentLearningFeedLessons).mockResolvedValue([]);
	vi.mocked(listApprovedAgentLessons).mockResolvedValue([]);
	vi.mocked(getLearningInteractionsByIds).mockResolvedValue([]);
	vi.mocked(recordLearningInteraction).mockResolvedValue({
		event: { id: "fixture-evidence" },
		duplicate: false,
	} as never);
	vi.mocked(insertSessionFeedbackLesson).mockImplementation(
		async (_db, fact) => fact as never,
	);
});
it("confirms owner feedback privately with cross-harness scope and canonical evidence", async () => {
	const result = await recordSessionFeedback(
		{} as never,
		scope,
		[
			{
				...candidate,
				repository:
					"https://user:pw@github.com/fixture/meadow.git?credential=placeholder",
			},
		],
		async () => '{"novel":[0]}',
	);
	expect(result.lessons[0]?.status).toBe("confirmed");
	const fact = vi.mocked(insertSessionFeedbackLesson).mock.calls[0]![1];
	expect(fact.visibility).toBe("private");
	expect(fact.reviewStatus).toBe("confirmed");
	expect(fact.metadata?.learningFeed).toMatchObject({
		ownerUserId: "fixture-user",
		scope: { repo: "github.com/fixture/meadow", harness: "general" },
		evidence: {
			supportCount: 1,
			state: "live",
			sources: [
				{ id: "fixture-evidence", kind: "correction", quote: candidate.quote },
			],
		},
	});
});
it("deduplicates text and semantic paraphrases", async () => {
	vi.mocked(listCurrentLearningFeedLessons).mockResolvedValue([
		{
			id: "existing",
			content: "Never mention Meadow!",
			metadata: null,
			topicKey: "learning-feed:fixture",
			reviewStatus: "confirmed",
		},
	]);
	const model = vi.fn(async () => '{"novel":[]}');
	expect(
		(await recordSessionFeedback({} as never, scope, [candidate], model))
			.lessons[0]?.id,
	).toBe("existing");
	expect(model).not.toHaveBeenCalled();
	await recordSessionFeedback(
		{} as never,
		scope,
		[{ ...candidate, text: "Avoid mentioning Meadow." }],
		model,
	);
	expect(insertSessionFeedbackLesson).not.toHaveBeenCalled();
});
it.each([null, "not JSON", '{"novel":[1]}', new Error("model unavailable")])(
	"reports comparison unavailability without writes and permits a retry: %j",
	async (response) => {
		await expect(
			recordSessionFeedback({} as never, scope, [candidate], async () => {
				if (response instanceof Error) throw response;
				return response;
			}),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Feedback comparison unavailable",
		});
		expect(recordLearningInteraction).not.toHaveBeenCalled();
		expect(insertSessionFeedbackLesson).not.toHaveBeenCalled();
		await expect(
			recordSessionFeedback(
				{} as never,
				scope,
				[candidate],
				async () => '{"novel":[0]}',
			),
		).resolves.toMatchObject({ lessons: [{ status: "confirmed" }] });
	},
);
it("records feedback as pending when Jev has no published rate", async () => {
	const novelty = vi.fn().mockRejectedValue(new JevMissingRateError());
	const result = await recordSessionFeedback(
		{} as never,
		scope,
		[candidate],
		novelty,
	);
	expect(result.lessons).toMatchObject([
		{ text: candidate.text, status: "pending" },
	]);
	expect(recordLearningInteraction).toHaveBeenCalledOnce();
	expect(holdLessonsForCorrection).not.toHaveBeenCalled();
});
it("project notes stay pending and a replay uses the same fact identity", async () => {
	await recordSessionFeedback(
		{} as never,
		scope,
		[{ ...candidate, kind: "project" }],
		async () => '{"novel":[0]}',
	);
	const first = vi.mocked(insertSessionFeedbackLesson).mock.calls[0]![1];
	expect(first.reviewStatus).toBe("pending");
	await recordSessionFeedback(
		{} as never,
		scope,
		[candidate],
		async () => '{"novel":[0]}',
	);
	expect(vi.mocked(insertSessionFeedbackLesson).mock.calls[1]![1].id).toBe(
		first.id,
	);
});

it("normalizes quote whitespace exactly as live evidence validation does", async () => {
	await recordSessionFeedback(
		{} as never,
		scope,
		[{ ...candidate, quote: "Never\nmention  Meadow." }],
		async () => '{"novel":[0]}',
	);
	const fact = vi.mocked(insertSessionFeedbackLesson).mock.calls[0]![1];
	expect(fact.metadata?.learningFeed).toMatchObject({
		evidence: { sources: [{ quote: "Never mention Meadow." }] },
	});
	expect(
		vi.mocked(recordLearningInteraction).mock.calls[0]![1].metadata?.answer,
	).toBe("Never mention Meadow.");
});

it("deduplicates legacy repo slugs against an origin URL", async () => {
	vi.mocked(listApprovedAgentLessons).mockResolvedValue([
		{
			id: "legacy",
			topicKey: "learning-feed:fixture",
			content: candidate.text,
			priority: "active",
			confidence: 1,
			createdAt: null,
			updatedAt: null,
			metadata: {
				learningFeed: {
					scope: { repo: "meadow", harness: "general", topic: "general" },
				},
			},
		},
	]);
	const result = await recordSessionFeedback(
		{} as never,
		scope,
		[{ ...candidate, repository: "https://github.com/fixture/meadow.git" }],
		async () => {
			throw new Error("Exact duplicate needs no model");
		},
	);
	expect(result.lessons[0]?.id).toBe("legacy");
	expect(insertSessionFeedbackLesson).not.toHaveBeenCalled();
});

it("reuses a file's recorded lesson when a retry extracts a paraphrase", async () => {
	const evidence = {
		version: 1,
		state: "live",
		supportCount: 1,
		sources: [
			{ kind: "correction", id: "file-evidence", quote: candidate.quote },
		],
	};
	vi.mocked(listCurrentLearningFeedLessons).mockResolvedValue([
		{
			id: "imported",
			content: "The first extraction of the note.",
			topicKey: "learning-feed:fixture",
			reviewStatus: "confirmed",
			metadata: { learningFeed: { evidence } },
		},
	]);
	vi.mocked(getLearningInteractionsByIds).mockResolvedValue([
		{
			id: "file-evidence",
			actorType: "user",
			actorId: scope.ownerUserId,
			surface: "agent_session_feedback",
			targetId: "imported",
			metadata: {
				sourceFile: "/fixture/feedback.md",
				sourceHash: "a".repeat(64),
			},
		} as never,
	]);
	const model = vi.fn(async () => '{"novel":[0]}');
	const result = await recordSessionFeedback(
		{} as never,
		scope,
		[
			{
				...candidate,
				text: "A differently worded retry of the same note.",
				sourceFile: "/fixture/feedback.md",
				sourceHash: "a".repeat(64),
			},
		],
		model,
	);
	expect(result.lessons).toEqual([
		{
			id: "imported",
			text: "The first extraction of the note.",
			status: "duplicate",
		},
	]);
	expect(model).not.toHaveBeenCalled();
	expect(recordLearningInteraction).not.toHaveBeenCalled();
});

it("fences concurrent file imports by source hash while retaining the first evidence quote", async () => {
	vi.mocked(recordLearningInteraction).mockResolvedValue({
		event: {
			id: "fixture-evidence",
			metadata: { candidate: candidate.text, answer: candidate.quote },
		},
		duplicate: true,
	} as never);
	for (const text of [candidate.text, "A paraphrased extraction."])
		await recordSessionFeedback(
			{} as never,
			scope,
			[
				{
					...candidate,
					text,
					sourceFile: "/fixture/feedback.md",
					sourceHash: "b".repeat(64),
				},
			],
			async () => '{"novel":[0]}',
		);
	const facts = vi
		.mocked(insertSessionFeedbackLesson)
		.mock.calls.map((call) => call[1]);
	expect(facts[0]!.id).toBe(facts[1]!.id);
	expect(facts[1]!.content).toBe(candidate.text);
	expect(facts[1]!.metadata?.learningFeed).toMatchObject({
		evidence: {
			sources: [
				{ id: "fixture-evidence", kind: "correction", quote: candidate.quote },
			],
		},
	});
});
