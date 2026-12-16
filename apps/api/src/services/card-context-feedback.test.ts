import { expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	record: vi.fn(),
}));
vi.mock("@tedix/db/queries/user-configs", () => ({
	getUserConfig: mocks.get,
	putUserConfig: vi.fn(),
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	recordLearningInteraction: mocks.record,
	listLearningInteractions: vi.fn(),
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
