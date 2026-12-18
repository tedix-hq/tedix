import { expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	record: vi.fn(),
	list: vi.fn(),
}));
vi.mock("@tedix/db/queries/user-configs", () => ({
	getUserConfig: mocks.get,
	putUserConfig: vi.fn(),
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	recordLearningInteraction: mocks.record,
	listLearningInteractions: mocks.list,
}));
vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	createFact: vi.fn(),
	findCurrentFactsByTopicKey: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/agent-lessons", () => ({
	decisionLessonEvidence: vi.fn(),
	listArchivedLearningFeedLessons: vi.fn(),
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
