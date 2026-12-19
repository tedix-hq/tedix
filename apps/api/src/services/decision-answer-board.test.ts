import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";

const mocks = vi.hoisted(() => ({
	call: vi.fn(),
	comment: vi.fn(),
	work: vi.fn(),
	bySource: vi.fn(),
	assign: vi.fn(),
	own: vi.fn(),
}));
vi.mock("./decision-yes-assign", () => ({ assignAgentOnYes: mocks.assign }));
vi.mock("@orpc/server", () => ({ call: mocks.call }));
vi.mock("@tedix/db/queries/work-items/comments", () => ({
	addWorkItemCommentIfAbsent: mocks.comment,
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemById: mocks.work,
	getWorkItemBySourceIntentId: mocks.bySource,
}));
vi.mock("@tedix/db/queries/work-items/work-item-specification", () => ({
	updateWorkItemSpecification: mocks.own,
}));
vi.mock("../rpc/routers/work-items/work-item-create", () => ({
	createProcedure: "create",
}));
vi.mock("../rpc/routers/work-items/work-item-accept", () => ({
	acceptProcedure: "accept",
}));
vi.mock("../rpc/routers/work-items/work-item-review", () => ({
	cancelFactoryWorkItemProcedure: "cancel",
}));

import { recordDecisionAnswerOnBoard } from "./decision-answer-board";
import {
	answerDisposition,
	type BoardAnswer,
} from "./decision-answer-board-inputs";

const orgId = "11111111-1111-4111-8111-111111111111";
const projectId = "33333333-3333-4333-8333-333333333333";
const workId = "44444444-4444-4444-8444-444444444444";
const context = { db: {}, organizationId: orgId } as unknown as BaseContext;
const card = {
	id: "22222222-2222-4222-8222-222222222222",
	orgId,
	kind: "question",
	status: "resolved",
	subject: "11 · Keep rarely used recovery tools",
	prompt: "Keep recovery tools available.",
	workItemId: null,
	projectId,
	targetType: "user",
	targetId: "user-1",
	metadata: {},
} as unknown as Parameters<typeof recordDecisionAnswerOnBoard>[1]["request"];
const yes: BoardAnswer = {
	kind: "answer",
	responseId: "resp-1",
	responseKind: "answer",
	body: "Yes, prioritise this",
	choice: "approve",
	at: "2026-11-05T08:45:00.000Z",
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.work.mockResolvedValue({ id: workId });
	mocks.bySource.mockResolvedValue(null);
	mocks.comment.mockResolvedValue({ inserted: true });
	mocks.call.mockImplementation(async (procedure: string) =>
		procedure === "create" ? { id: workId, disposition: "proposed" } : {},
	);
});

describe("recordDecisionAnswerOnBoard", () => {
	it("creates accepted Work in the card's project for an explicit yes", async () => {
		const result = await recordDecisionAnswerOnBoard(context, {
			orgId,
			request: card,
			answer: yes,
		});
		expect(result).toEqual({ workItemId: workId, created: true });
		const [, input] = mocks.call.mock.calls[0]!;
		expect(input).toMatchObject({
			title: card.subject,
			projectId,
			sourceIntentId: `decision-card:${card.id}`,
			description: expect.stringContaining("Yes, prioritise this"),
		});
		expect(input).not.toHaveProperty("workClass");
		expect(mocks.call.mock.calls[1]?.[0]).toBe("accept");
		expect(mocks.assign).toHaveBeenCalledWith(context, {
			orgId,
			workItemId: workId,
			personId: "user-1",
		});
		expect(mocks.comment.mock.calls[0]?.[1]).toMatchObject({
			id: `decision-answer:${card.id}:resp-1`,
			workItemId: workId,
		});
	});

	it("leaves accepted or declined linked Work alone", async () => {
		mocks.work.mockResolvedValue({ id: workId, disposition: "accepted" });
		await recordDecisionAnswerOnBoard(context, {
			orgId,
			request: { ...card, workItemId: workId },
			answer: yes,
		});
		mocks.work.mockResolvedValue({ id: workId, disposition: "proposed" });
		await recordDecisionAnswerOnBoard(context, {
			orgId,
			request: {
				...card,
				workItemId: workId,
				metadata: { decisionDeck: { kind: "decision" } },
			} as typeof card,
			answer: { ...yes, choice: "reject" },
		});
		expect(mocks.call).not.toHaveBeenCalled();
	});

	it("links the Work already created from this card instead of duplicating it", async () => {
		mocks.bySource.mockResolvedValue({ id: workId, disposition: "accepted" });
		const result = await recordDecisionAnswerOnBoard(context, {
			orgId,
			request: card,
			answer: yes,
		});
		expect(result).toEqual({ workItemId: workId, created: false });
		expect(mocks.call).not.toHaveBeenCalled();
		expect(mocks.comment).toHaveBeenCalledTimes(1);
	});

	it("recovers the winner when a concurrent create loses the source-intent race", async () => {
		mocks.bySource
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ id: workId });
		mocks.call.mockRejectedValueOnce(new Error("UNIQUE constraint failed"));
		const result = await recordDecisionAnswerOnBoard(context, {
			orgId,
			request: card,
			answer: yes,
		});
		expect(result).toEqual({ workItemId: workId, created: false });
		expect(mocks.call).toHaveBeenCalledTimes(1);
	});

	it("cancels Work created for a not-needed answer and leaves other answers proposed", async () => {
		await recordDecisionAnswerOnBoard(context, {
			orgId,
			request: card,
			answer: { ...yes, choice: "reject", body: "Not needed" },
		});
		expect(mocks.call.mock.calls[1]?.[0]).toBe("cancel");
		expect(mocks.assign).not.toHaveBeenCalled();
		expect(answerDisposition({ ...yes, choice: "later" })).toBe("propose");
	});
});
