import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DeckLearnedRule } from "@tedix/api-contract/schemas/deck-pipeline";
import { deckSourceKey } from "@tedix/api-contract/utils/deck-keys";
import type { BaseContext } from "../rpc/orpc";

const mocks = vi.hoisted(() => ({
	actor: vi.fn(),
	interaction: vi.fn(),
	append: vi.fn(),
	record: vi.fn(),
	history: vi.fn(),
	readRules: vi.fn(),
	setRules: vi.fn(),
	board: vi.fn(),
}));
vi.mock("./decision-answer-board", () => ({
	recordDecisionAnswerOnBoard: mocks.board,
}));
vi.mock("../rpc/routers/work-items-principal", () => ({
	verifiedActiveWorkActor: mocks.actor,
}));
vi.mock("@tedix/db/queries/work-items/interaction-reads", () => ({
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
vi.mock("@tedix/db/queries/work-items/deck-sweep", () => ({
	readDeckRules: mocks.readRules,
	setDeckRules: mocks.setRules,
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
const existingRule: DeckLearnedRule = {
	id: "rule-1",
	recipientId: "user-1",
	sourceKey: "external_agent:agent-1",
	reason: "not_for_me",
	sentence: "Cards from agent agent-1 stay off your Deck.",
	evidenceIds: ["a", "b", "c"],
	createdAt: "2026-10-20T00:00:00.000Z",
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.actor.mockResolvedValue({ type: "user", id: "user-1" });
	mocks.interaction.mockResolvedValue(card);
	mocks.append.mockResolvedValue({ revision: 2 });
	mocks.record.mockResolvedValue(true);
	mocks.history.mockResolvedValue([]);
	mocks.readRules.mockReset().mockResolvedValue({
		rules: [],
		ruleAfterReasons: 3,
		version: null,
	});
	mocks.setRules.mockReset().mockResolvedValue(true);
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
		const otherRule = { ...existingRule, id: "rule-2", recipientId: "user-2" };
		mocks.readRules.mockResolvedValue({
			rules: [existingRule, otherRule],
			version: "initial",
		});
		expect(await removeDeckRule(context, { ruleId: "rule-2" })).toEqual({
			removed: false,
			rules: [existingRule],
		});
		expect(await removeDeckRule(context, { ruleId: "rule-1" })).toEqual({
			removed: true,
			rules: [],
		});
		expect(mocks.setRules).toHaveBeenCalledExactlyOnceWith(
			context.db,
			orgId,
			[otherRule],
			"initial",
		);
	});
});

it.each(["removal", "creation"])(
	"preserves both rule edits when %s writes first",
	async (firstWriter) => {
		let rules = [existingRule];
		const initialVersion = JSON.stringify(rules);
		let reads = 0;
		const bothRead = Promise.withResolvers<void>();
		const firstWrite = Promise.withResolvers<void>();
		mocks.readRules.mockImplementation(async () => {
			const snapshot = {
				rules,
				ruleAfterReasons: 3,
				version: JSON.stringify(rules),
			};
			reads++;
			if (reads === 2) bothRead.resolve();
			await bothRead.promise;
			return snapshot;
		});
		mocks.setRules.mockImplementation(
			async (_db, _orgId, next: DeckLearnedRule[], expectedVersion: string) => {
				if (expectedVersion === initialVersion) {
					const writer = next.length === 0 ? "removal" : "creation";
					if (writer !== firstWriter) await firstWrite.promise;
				}
				if (expectedVersion !== JSON.stringify(rules)) return false;
				rules = next;
				firstWrite.resolve();
				return true;
			},
		);
		mocks.history.mockResolvedValue(
			["earlier-1", "earlier-2"].map((clientEventId) => ({
				clientEventId,
				metadata: { reasonChip: "expired", sourceKey: deckSourceKey(card) },
			})),
		);

		const [removed, marked] = await Promise.all([
			removeDeckRule(context, { ruleId: existingRule.id }),
			markDeckCardNotUseful(context, { requestId: cardId, reason: "expired" }),
		]);

		expect(removed.removed).toBe(true);
		expect(marked.rule).toMatchObject({ reason: "expired" });
		expect(rules).toEqual([marked.rule]);
		expect(mocks.setRules).toHaveBeenCalledTimes(3);
		expect(mocks.append).toHaveBeenCalledTimes(1);
	},
);
