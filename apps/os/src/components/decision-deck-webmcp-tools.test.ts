import { describe, expect, it, vi } from "vite-plus/test";
import type {
	DeckCardAgentHandle,
	DeckNotUsefulHandle,
} from "@/lib/deck-card-agent";
import {
	buildDecisionDeckWebMcpTools,
	type DecisionDeckController,
} from "./decision-deck-webmcp-tools";

function deck() {
	const agent: DeckCardAgentHandle = {
		kind: "question",
		field: "answer",
		value: "",
		suggestedAnswers: ["Friday"],
		actions: [
			{
				id: "answer",
				label: "Answer",
				intent: "approve",
				needsConfirmation: false,
				disabled: false,
			},
			{
				id: "decline",
				label: "Decline",
				intent: "reject",
				needsConfirmation: false,
				disabled: false,
			},
		],
		stagedOptionId: null,
		busy: false,
		fill: vi.fn((text: string) => {
			agent.value = text;
			return { ok: true as const, status: "filled" };
		}),
		stage: vi.fn((optionId: string) => {
			agent.stagedOptionId = optionId;
			return { ok: true as const, status: "staged" };
		}),
		submit: vi.fn(async () => ({ ok: true as const, status: "saved" })),
	};
	const notUseful: DeckNotUsefulHandle = {
		reasons: ["duplicate"],
		mark: vi.fn(async () => ({
			ok: true as const,
			status: "marked_not_useful",
		})),
	};
	const state: DecisionDeckController = {
		mode: "decide",
		card: { id: "card-1", kind: "question", label: "When?", decision: null },
		readiness: null,
		remaining: 2,
		agent: () => agent,
		notUseful: () => notUseful,
		later: vi.fn(),
	};
	const tools = buildDecisionDeckWebMcpTools(() => state);
	const tool = (name: string) => {
		const found = tools.find((candidate) => candidate.name === name);
		if (!found) throw new Error(`missing ${name}`);
		return found;
	};
	return { state, agent, notUseful, tool };
}

describe("Decision deck WebMCP tools", () => {
	it("submits only with confirmedByUser and only the prepared option", async () => {
		const { tool, agent } = deck();
		const respond = tool("respond_decision_card");
		const answer = { cardId: "card-1", optionId: "answer" };
		const unprepared = await respond.execute({
			...answer,
			confirmedByUser: true,
		});
		expect(unprepared.isError).toBe(true);

		await tool("set_decision_card_option").execute(answer);
		const unconfirmed = await respond.execute({
			...answer,
			confirmedByUser: false,
		});
		expect(unconfirmed.isError).toBe(true);
		const missing = await respond.execute(answer);
		expect(missing.isError).toBe(true);
		const other = await respond.execute({
			cardId: "card-1",
			optionId: "decline",
			confirmedByUser: true,
		});
		expect(other.isError).toBe(true);
		expect(agent.submit).not.toHaveBeenCalled();

		const saved = await respond.execute({
			...answer,
			confirmedByUser: true,
		});
		expect(saved.structuredContent).toEqual({
			cardId: "card-1",
			status: "saved",
		});
		expect(agent.submit).toHaveBeenCalledExactlyOnceWith("answer");
	});

	it("refuses every write on a card that is not on screen", async () => {
		const { tool, agent, notUseful, state } = deck();
		agent.stagedOptionId = "answer";
		const args = {
			cardId: "card-2",
			text: "x",
			optionId: "answer",
			reason: "duplicate",
			confirmedByUser: true,
		};
		for (const name of [
			"set_decision_card_answer",
			"set_decision_card_option",
			"set_decision_card_later",
			"set_decision_card_not_useful",
			"respond_decision_card",
		]) {
			const result = await tool(name).execute(args);
			expect(result.isError, name).toBe(true);
		}
		expect(agent.fill).not.toHaveBeenCalled();
		expect(agent.stage).not.toHaveBeenCalled();
		expect(agent.submit).not.toHaveBeenCalled();
		expect(notUseful.mark).not.toHaveBeenCalled();
		expect(state.later).not.toHaveBeenCalled();
	});

	it("keeps past decisions read-only", async () => {
		const { tool, state, agent } = deck();
		state.mode = "history";
		const result = await tool("set_decision_card_answer").execute({
			cardId: "card-1",
			text: "Friday",
		});
		expect(result.isError).toBe(true);
		expect(agent.fill).not.toHaveBeenCalled();
	});
});
