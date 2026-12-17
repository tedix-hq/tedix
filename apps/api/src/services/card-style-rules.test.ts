import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	listRules: vi.fn(),
	reviewRule: vi.fn(),
	recordInteraction: vi.fn(),
}));
vi.mock("./card-revisions", () => ({ cardRevisionAccess: mocks.access }));
vi.mock("@tedix/db/queries/work-items/card-style-rules", () => ({
	listPersonalCardStyleRules: mocks.listRules,
	getPersonalCardStyleRule: vi.fn(),
	reviewPersonalCardStyleRule: mocks.reviewRule,
	getPersonalCardStyleProposal: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/card-revisions", () => ({
	listCardRevisions: vi.fn(),
	getCardRevision: vi.fn(),
	latestCardChangeRequest: vi.fn(),
	cardChangeHasRevision: vi.fn(),
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	recordLearningInteraction: mocks.recordInteraction,
}));
vi.mock("@tedix/db/queries/learning-feedback", () => ({
	getLearningImprovementProposal: vi.fn(),
	proposeLearningImprovement: vi.fn(),
	updateLearningImprovementProposal: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/session-feedback", () => ({
	insertSessionFeedbackLesson: vi.fn(),
}));
vi.mock("@tedix/db/queries/decision-learning-config", () => ({
	getDecisionLearningConfig: vi.fn(),
}));
vi.mock("./lesson-distiller", () => ({ runDistillModel: vi.fn() }));

import {
	readCardStyleRules,
	rememberCardStyle,
	reviewCardStyleRule,
} from "./card-style-rules";

const ORG = "org-fictional";
const REQUEST = "11111111-1111-4111-8111-111111111111";
const EVENT = "22222222-2222-4222-8222-222222222222";

function context(sub = "subject-ada") {
	return {
		db: {},
		env: {},
		authType: "user",
		user: { sub },
	} as unknown as BaseContext;
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("card style rules access", () => {
	it("refuses a person who is not the card's recipient", async () => {
		mocks.access.mockResolvedValue({ orgId: ORG, recipient: false });
		await expect(
			rememberCardStyle(context(), {
				requestId: REQUEST,
				expectedRevision: 2,
				contentKind: "email",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.recordInteraction).not.toHaveBeenCalled();
	});

	it("returns no rules to someone who is not the recipient", async () => {
		const rules = await readCardStyleRules(context(), {
			orgId: ORG,
			recipient: false,
		} as never);
		expect(rules).toEqual([]);
		expect(mocks.listRules).not.toHaveBeenCalled();
	});

	it("refuses a rule owned by someone else", async () => {
		mocks.access.mockResolvedValue({ orgId: ORG, recipient: true });
		mocks.reviewRule.mockResolvedValue(null);
		await expect(
			reviewCardStyleRule(context("subject-grace"), {
				requestId: REQUEST,
				ruleId: EVENT,
				decision: "keep",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.recordInteraction).not.toHaveBeenCalled();
	});
});
