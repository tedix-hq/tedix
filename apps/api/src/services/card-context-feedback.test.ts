import { afterEach, expect, it, vi } from "vite-plus/test";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	put: vi.fn(),
	record: vi.fn(),
	list: vi.fn(),
	createFact: vi.fn(),
}));
vi.mock("@tedix/db/queries/user-configs", () => ({
	getUserConfig: mocks.get,
	putUserConfig: mocks.put,
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	recordLearningInteraction: mocks.record,
	listLearningInteractions: mocks.list,
}));
vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	createFact: mocks.createFact,
	findCurrentFactsByTopicKey: async () => [],
}));
vi.mock("@tedix/db/queries/memory-graph/agent-lesson-evidence", () => ({
	decisionLessonEvidence: async () => ({ state: "live" }),
}));
vi.mock("@tedix/db/queries/memory-graph/learning-feed-lessons", () => ({
	listArchivedLearningFeedLessons: async () => [],
}));
vi.mock("@tedix/db/queries/memory-graph/domains", () => ({
	getOrCreateDomain: async () => ({ id: "fictional-domain" }),
}));
import { recordCardContext } from "./card-context-feedback";
import type { BaseContext } from "../rpc/orpc";

const context = {
	organizationId: "fictional-org",
	userId: "fictional-internal-user",
	db: {},
} as BaseContext;

afterEach(() => {
	vi.useRealTimers();
	vi.resetAllMocks();
});

it("rejects feedback without a personal sampled question and refuses another organization", async () => {
	mocks.get.mockImplementation(async (_db, input) =>
		input.userId === context.userId && input.key === context.organizationId
			? {
					revision: 1,
					value: {
						count: 15,
						seen: ["a"],
						sampled: { a: "relationship.followup" },
					},
				}
			: null,
	);
	await expect(
		recordCardContext(context, "fictional-person", {
			cardId: "unseen",
			clientEventId: crypto.randomUUID(),
			enough: false,
			chip: "who",
		}),
	).rejects.toThrow("no context question");
	await expect(
		recordCardContext(
			{ ...context, organizationId: "fictional-other-org" },
			"fictional-person",
			{ cardId: "a", clientEventId: crypto.randomUUID(), enough: true },
		),
	).rejects.toThrow("no context question");
	expect(mocks.record).not.toHaveBeenCalled();
});

it.each(["inline", "background"])(
	"saves feedback and warns once when %s learning throws",
	async (mode) => {
		mocks.get.mockResolvedValue({
			revision: 1,
			value: {
				sampled: { a: "relationship.followup" },
				answered: ["a"],
			},
		});
		mocks.list.mockImplementationOnce(() => {
			throw new TypeError("private learning error");
		});
		const waitUntil = vi.fn<(learning: Promise<unknown>) => void>();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const requestContext =
				mode === "background" ? { ...context, waitUntil } : context;
			await expect(
				recordCardContext(requestContext, "fictional-person", {
					cardId: "a",
					clientEventId: crypto.randomUUID(),
					enough: false,
					chip: "who",
				}),
			).resolves.toEqual({ saved: true });
			if (mode === "background") {
				expect(waitUntil).toHaveBeenCalledTimes(1);
				await expect(waitUntil.mock.calls[0]![0]).resolves.toBeUndefined();
			}
			expect(warn.mock.calls).toEqual([
				[
					{
						component: "card-context-feedback",
						event: "card_context_learning_failed",
						exception: { type: "TypeError" },
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
	},
);

it("retries a budget-blocked lesson after the next UTC day begins", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));
	const decisionClass = "relationship.followup";
	const actorId = "fictional-person";
	const chip = "who";
	let rule: { revision: number; value: Record<string, unknown> } | null = null;
	mocks.get.mockImplementation(async (_db, input) =>
		input.namespace === "card-context-rule.v1"
			? rule
			: {
					revision: 1,
					value: { sampled: { a: decisionClass }, answered: ["a"] },
				},
	);
	mocks.put.mockImplementation(async (_db, input) => {
		const revision = rule?.revision ?? 0;
		if (input.expectedRevision !== revision) return { ok: false };
		rule = { revision: revision + 1, value: input.value };
		return { ok: true, row: rule };
	});
	mocks.list.mockResolvedValue(
		["a", "b", "c"].map((targetId) => ({
			id: `event-${targetId}`,
			targetId,
			actorType: "user",
			actorId,
			metadata: { decisionClass, chip, enough: false },
		})),
	);
	mocks.createFact
		.mockRejectedValueOnce(
			new FactChangeBudgetExceeded(context.organizationId!),
		)
		.mockResolvedValueOnce({});
	const sendFeedback = () =>
		recordCardContext(context, actorId, {
			cardId: "a",
			clientEventId: "event-a",
			enough: false,
			chip,
		});

	await sendFeedback();
	const retryAt = Date.parse("2027-01-01T00:00:00Z");
	expect(rule).toEqual({ revision: 2, value: { retryAt } });

	vi.setSystemTime(retryAt - 1);
	await sendFeedback();
	expect(mocks.createFact).toHaveBeenCalledTimes(1);

	vi.setSystemTime(retryAt);
	await sendFeedback();
	expect(mocks.createFact).toHaveBeenCalledTimes(2);
	expect(rule).toEqual({ revision: 4, value: { done: true } });
});
