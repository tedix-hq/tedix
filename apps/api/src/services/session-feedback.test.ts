vi.mock("./lesson-evidence", () => ({ holdLessonsForCorrection: vi.fn() }));
import { beforeEach, expect, it, vi } from "vite-plus/test";
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	recordLearningInteraction: vi.fn(),
	getLearningInteractionsByIds: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/learning-feed-lessons", () => ({
	listCurrentLessonsForComparison: vi.fn(),
	listApprovedLessonsForComparison: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/session-feedback", () => ({
	insertSessionFeedbackLesson: vi.fn(),
}));
vi.mock("./jev-memory-policy", () => ({
	resolveMemoryJudgmentRoute: vi.fn(async () => ({ mode: "enforce" })),
}));
vi.mock("./jev-judgment", async (original) => ({
	...(await original<typeof import("./jev-judgment")>()),
	executeJevJudgment: vi.fn(),
}));
import {
	getLearningInteractionsByIds,
	recordLearningInteraction,
} from "@tedix/db/queries/learning-interactions";
import {
	listCurrentLessonsForComparison,
	listApprovedLessonsForComparison,
} from "@tedix/db/queries/memory-graph/learning-feed-lessons";
import { insertSessionFeedbackLesson } from "@tedix/db/queries/memory-graph/session-feedback";
import { executeJevJudgment } from "./jev-judgment";
import { ledgerLessonNoveltyModel } from "./request-ledger-lessons";
import {
	recordSessionFeedback,
	SESSION_FEEDBACK_BUDGET_MS,
} from "./session-feedback";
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
	vi.mocked(listCurrentLessonsForComparison).mockResolvedValue([]);
	vi.mocked(listApprovedLessonsForComparison).mockResolvedValue([]);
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
it("reports the saved lesson as a duplicate when another session sends it again", async () => {
	vi.mocked(recordLearningInteraction).mockResolvedValue({
		event: { id: "fixture-evidence", threadId: "fixture-earlier-session" },
		duplicate: true,
	} as never);
	const result = await recordSessionFeedback(
		{} as never,
		scope,
		[candidate],
		async () => '{"novel":[0]}',
	);
	expect(result.lessons[0]?.status).toBe("duplicate");
	expect(vi.mocked(recordLearningInteraction).mock.calls[0]![1]).toMatchObject({
		threadId: candidate.sessionKey,
		replayAcrossThreads: true,
	});
});
it("keeps feedback the comparison judges unclear for review instead of failing", async () => {
	vi.mocked(executeJevJudgment).mockResolvedValue({
		answers: {
			candidate_0: { type: "choice", choice: "novel" },
			candidate_1: { type: "choice", choice: "unclear" },
		},
	} as never);
	const result = await recordSessionFeedback(
		{} as never,
		scope,
		[candidate, { ...candidate, text: "Always cite the source file." }],
		ledgerLessonNoveltyModel({} as never, { db: {} as never, ...scope }),
	);
	expect(result.lessons.map((lesson) => lesson.status)).toEqual([
		"confirmed",
		"pending",
	]);
	expect(
		vi.mocked(insertSessionFeedbackLesson).mock.calls[1]![1],
	).toMatchObject({
		reviewStatus: "pending",
		usePolicy: "requires_user_confirmation",
	});
});
it("saves for review and names the step when the comparison outlasts its budget", async () => {
	vi.useFakeTimers();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const run = recordSessionFeedback(
			{} as never,
			scope,
			[candidate],
			() => new Promise<string>(() => {}),
		);
		await vi.advanceTimersByTimeAsync(SESSION_FEEDBACK_BUDGET_MS.compareRules);
		const result = await run;
		expect(result.lessons.map((lesson) => lesson.status)).toEqual(["pending"]);
		expect(result.slowStep).toEqual({
			step: "compare_rules",
			budgetMs: SESSION_FEEDBACK_BUDGET_MS.compareRules,
		});
	} finally {
		vi.useRealTimers();
		vi.mocked(console.warn).mockRestore();
	}
});
it("saves for review and names the step when loading lessons outlasts its budget", async () => {
	vi.useFakeTimers();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.mocked(listCurrentLessonsForComparison).mockImplementation(
		() => new Promise<never>(() => {}),
	);
	const novelty = vi.fn(async () => '{"novel":[0]}');
	try {
		const run = recordSessionFeedback({} as never, scope, [candidate], novelty);
		await vi.advanceTimersByTimeAsync(SESSION_FEEDBACK_BUDGET_MS.loadLessons);
		const result = await run;
		expect(result.lessons.map((lesson) => lesson.status)).toEqual(["pending"]);
		expect(result.slowStep).toEqual({
			step: "load_lessons",
			budgetMs: SESSION_FEEDBACK_BUDGET_MS.loadLessons,
		});
		expect(novelty).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "session_feedback.comparison_skipped",
				step: "load_lessons",
				phase: "lesson_rows",
				failure: "step_timeout",
				elapsedMs: SESSION_FEEDBACK_BUDGET_MS.loadLessons,
			}),
		);
	} finally {
		vi.useRealTimers();
		warn.mockRestore();
	}
});
it("fails with the slow step's name when a lesson write outlasts the deadline", async () => {
	vi.useFakeTimers();
	vi.mocked(insertSessionFeedbackLesson).mockImplementation(
		() => new Promise<never>(() => {}),
	);
	try {
		const run = expect(
			recordSessionFeedback(
				{} as never,
				scope,
				[candidate],
				async () => '{"novel":[0]}',
			),
		).rejects.toMatchObject({ step: "write_lessons" });
		// The event id is hashed on real time; wait for the write to start.
		await vi.waitFor(() =>
			expect(insertSessionFeedbackLesson).toHaveBeenCalled(),
		);
		await vi.advanceTimersByTimeAsync(SESSION_FEEDBACK_BUDGET_MS.total);
		await run;
	} finally {
		vi.useRealTimers();
	}
});
it("saves feedback for review when the comparison throws or returns a malformed result", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	for (const [novelty, failure] of [
		[
			async () => {
				throw new TypeError("upstream reset");
			},
			"error:TypeError",
		],
		[async () => '{"novel":[7]}', "malformed_result"],
	] as const) {
		vi.mocked(insertSessionFeedbackLesson).mockClear();
		const result = await recordSessionFeedback(
			{} as never,
			scope,
			[candidate],
			novelty,
		);
		expect(result.lessons.map((lesson) => lesson.status)).toEqual(["pending"]);
		expect(
			vi.mocked(insertSessionFeedbackLesson).mock.calls[0]![1].reviewStatus,
		).toBe("pending");
		expect(warn).toHaveBeenLastCalledWith(
			expect.objectContaining({
				event: "session_feedback.comparison_skipped",
				failure,
			}),
		);
	}
	warn.mockRestore();
});
