import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import type { BaseContext } from "../rpc/orpc";

const mocks = vi.hoisted(() => ({
	actor: vi.fn(),
	interaction: vi.fn(),
	append: vi.fn(),
	record: vi.fn(),
	history: vi.fn(),
	config: vi.fn(),
	setLearned: vi.fn(),
	board: vi.fn(),
}));
vi.mock("./decision-answer-board", () => ({
	recordDecisionAnswerOnBoard: mocks.board,
}));
vi.mock("../rpc/routers/work-items-principal", () => ({
	verifiedActiveWorkActor: mocks.actor,
}));
vi.mock("@tedix/db/queries/work-items/interactions", () => ({
	getWorkInteraction: mocks.interaction,
}));
vi.mock("./deck-curation", () => ({ appendCuration: mocks.append }));
vi.mock("./learning-interaction-recorder", () => ({
	observedLearningActor: () => ({ actorType: "user", actorId: "sub-1" }),
	recordObservedLearningInteraction: mocks.record,
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	listLearningInteractions: mocks.history,
}));
vi.mock("@tedix/db/queries/decision-learning-config", () => ({
	getDecisionLearningConfig: mocks.config,
}));
vi.mock("@tedix/db/queries/work-items/deck-sweep", () => ({
	setDeckPipelineLearned: mocks.setLearned,
}));
vi.mock("./card-revisions", () => ({
	cardOriginalBody: (request: { prompt: string }) => request.prompt,
}));

import { markDeckCardNotUseful, removeDeckRule } from "./deck-learning";

const orgId = "11111111-1111-4111-8111-111111111111";
const cardId = "22222222-2222-4222-8222-222222222222";
const context = { db: {}, organizationId: orgId } as unknown as BaseContext;
const card = {
	id: cardId,
	orgId,
	kind: "question",
	status: "open",
	version: 3,
	subject: "Keep the paused copy?",
	prompt: "I recommend deleting it.",
	creatorType: "external_agent",
	creatorId: "agent-1",
	targetType: "user",
	targetId: "user-1",
	metadata: { source: "deck-truth", cardRevision: 1 },
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.actor.mockResolvedValue({ type: "user", id: "user-1" });
	mocks.interaction.mockResolvedValue(card);
	mocks.append.mockResolvedValue({ revision: 2 });
	mocks.record.mockResolvedValue(true);
	mocks.history.mockResolvedValue([]);
	mocks.config.mockResolvedValue(DecisionLearningConfigSchema.parse({}));
});

vi.mock("../rpc/org-scope", () => ({ requireOrgId: () => orgId }));

describe("markDeckCardNotUseful", () => {
	it("refuses anyone but the recipient", async () => {
		mocks.actor.mockResolvedValue({ type: "tedi", id: "tedi-1" });
		await expect(
			markDeckCardNotUseful(context, { requestId: cardId, reason: "expired" }),
		).rejects.toThrow(/recipient/);
	});
});

describe("removeDeckRule", () => {
	it("removes only the caller's own rule", async () => {
		const rule = {
			id: "rule-1",
			recipientId: "user-1",
			sourceKey: "external_agent:agent-1",
			reason: "not_for_me",
			sentence: "Cards from agent agent-1 stay off your Deck.",
			evidenceIds: ["a", "b", "c"],
			createdAt: "2026-10-20T00:00:00.000Z",
		};
		mocks.config.mockResolvedValue(
			DecisionLearningConfigSchema.parse({
				deckPipeline: {
					rules: [rule, { ...rule, id: "rule-2", recipientId: "user-2" }],
				},
			}),
		);
		expect(await removeDeckRule(context, { ruleId: "rule-2" })).toEqual({
			removed: false,
			rules: [rule],
		});
		expect(await removeDeckRule(context, { ruleId: "rule-1" })).toEqual({
			removed: true,
			rules: [],
		});
		expect(mocks.setLearned.mock.calls[0]?.[2].rules).toEqual([
			{ ...rule, id: "rule-2", recipientId: "user-2" },
		]);
	});
});
