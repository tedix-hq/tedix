import { describe, expect, it, vi } from "vite-plus/test";
import { webMcpError } from "@tedix/webmcp-core/model-context";
import type {
	DeckCardAgentHandle,
	DeckNotUsefulHandle,
} from "@/lib/deck-card-agent";
import {
	buildDecisionDeckWebMcpTools,
	type DecisionDeckController,
} from "./decision-deck-webmcp-tools";

function handle(
	overrides: Partial<DeckCardAgentHandle> = {},
): DeckCardAgentHandle {
	const card: DeckCardAgentHandle = {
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
			card.value = text;
			return { ok: true as const, status: "filled" };
		}),
		stage: vi.fn((optionId: string) => {
			card.stagedOptionId = optionId;
			return { ok: true as const, status: "staged" };
		}),
		submit: vi.fn(async () => ({ ok: true as const, status: "saved" })),
		...overrides,
	};
	return card;
}

function deck(agent: DeckCardAgentHandle | null = handle()) {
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
		queue: [
			{ id: "card-1", label: "When?" },
			{ id: "card-2", label: "Which vendor?" },
		],
		agent: () => agent,
		notUseful: () => notUseful,
		later: vi.fn(),
		show: vi.fn((cardId: string) => cardId === "card-2"),
	};
	const tools = buildDecisionDeckWebMcpTools(() => state);
	const tool = (name: string) => {
		const found = tools.find((candidate) => candidate.name === name);
		if (!found) throw new Error(`missing ${name}`);
		return found;
	};
	return { state, agent, notUseful, tools, tool };
}

describe("Decision deck WebMCP tools", () => {
	it("registers reads, card actions and one deciding tool", () => {
		const { tools } = deck();
		expect(tools.map((tool) => tool.name)).toEqual([
			"get_decision_deck_card",
			"list_decision_deck_cards",
			"set_decision_deck_card",
			"set_decision_card_answer",
			"set_decision_card_option",
			"set_decision_card_later",
			"set_decision_card_not_useful",
			"respond_decision_card",
		]);
		for (const tool of tools.slice(2)) {
			expect(tool.annotations.readOnlyHint, tool.name).toBe(false);
			expect(tool.annotations.consequentialHint, tool.name).toBe(true);
		}
		expect(tools[0]!.annotations).toEqual({
			readOnlyHint: true,
			untrustedContentHint: true,
		});
		expect(tools[1]!.annotations).toEqual({
			readOnlyHint: true,
			untrustedContentHint: true,
		});
	});

	it("submits only with confirmedByUser and only the prepared option", async () => {
		const { tool, agent } = deck();
		const respond = tool("respond_decision_card");
		const unconfirmed = await respond.execute({
			cardId: "card-1",
			optionId: "answer",
			confirmedByUser: false,
		});
		expect(unconfirmed.isError).toBe(true);
		expect(unconfirmed.content[0]!.text).toContain("explicitly asked");
		const missing = await respond.execute({
			cardId: "card-1",
			optionId: "answer",
		});
		expect(missing.isError).toBe(true);
		const unprepared = await respond.execute({
			cardId: "card-1",
			optionId: "answer",
			confirmedByUser: true,
		});
		expect(unprepared.content[0]!.text).toContain("Prepare the option");
		expect(agent!.submit).not.toHaveBeenCalled();

		await tool("set_decision_card_option").execute({
			cardId: "card-1",
			optionId: "answer",
		});
		const other = await respond.execute({
			cardId: "card-1",
			optionId: "decline",
			confirmedByUser: true,
		});
		expect(other.isError).toBe(true);
		expect(agent!.submit).not.toHaveBeenCalled();

		const saved = await respond.execute({
			cardId: "card-1",
			optionId: "answer",
			confirmedByUser: true,
		});
		expect(saved.structuredContent).toEqual({
			cardId: "card-1",
			status: "saved",
		});
		expect(agent!.submit).toHaveBeenCalledWith("answer");
	});

	it("refuses every write on a card that is not on screen", async () => {
		const { tools, agent, notUseful, state } = deck();
		const args = {
			cardId: "card-2",
			text: "x",
			optionId: "answer",
			reason: "duplicate",
			confirmedByUser: true,
		};
		for (const tool of tools.slice(3)) {
			const result = await tool.execute(args);
			expect(result.isError, tool.name).toBe(true);
			expect(result.content[0]!.text, tool.name).toContain(
				'Card "card-2" is not the card on screen ("card-1")',
			);
		}
		expect(agent!.fill).not.toHaveBeenCalled();
		expect(agent!.stage).not.toHaveBeenCalled();
		expect(agent!.submit).not.toHaveBeenCalled();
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
		expect(result).toEqual(webMcpError("Past decisions are read-only."));
		expect(agent!.fill).not.toHaveBeenCalled();
	});
});
