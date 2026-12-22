import { describe, expect, it, vi } from "bun:test";
import { compileDirectives } from "./compiler.js";
import type { LlmChatParams, LlmClient } from "./llm-client.js";
import type { PlatformClient } from "./platform-client.js";

const RECORDS = [
	...Array.from({ length: 3 }, (_, i) => ({
		id: `d-${i}`,
		action: "Deploy the widget bundle to staging",
		category: "deployment",
		outcomeStatus: "success",
	})),
	...Array.from({ length: 3 }, (_, i) => ({
		id: `a-${i}`,
		action: "Authenticate the customer before any order action",
		category: "auth",
		outcomeStatus: "success",
	})),
	...Array.from({ length: 4 }, (_, i) => ({
		id: `b-${i}`,
		action: "Reconcile the invoice ledger before charging",
		category: "billing",
		outcomeStatus: i === 3 ? "failure" : "success",
	})),
];

function makePlatform() {
	return {
		getRationaleChain: vi.fn(async () => ({ data: RECORDS })),
		getContrastiveDecisions: vi.fn(async () => ({
			successes: [],
			failures: [],
		})),
	} as unknown as PlatformClient;
}

function makeLlm(directives: unknown[]) {
	return {
		chat: vi.fn(async (_request: LlmChatParams) => ({
			content: JSON.stringify({ directives }),
		})),
	};
}

async function compile(llm: LlmClient, log = vi.fn<(msg: string) => void>()) {
	return compileDirectives({
		platform: makePlatform(),
		llm,
		model: "test-model",
		logger: { log },
	});
}

describe("llmCompile provenance mapping", () => {
	it("maps evidence by echoed ID when the model skips a pattern", async () => {
		const llm = makeLlm([
			{
				patternId: "P1",
				strength: "always",
				directive: "Always deploy the widget bundle to staging first",
			},
			{
				patternId: "P3",
				strength: "prefer",
				directive: "Reconcile the invoice ledger before charging",
			},
		]);
		const directives = await compile(llm);
		const userMessage = llm.chat.mock.calls[0]![0].messages.find(
			(m) => m.role === "user",
		)?.content;
		expect(userMessage).toMatch(/\bP1\b/);
		expect(userMessage).toMatch(/\bP3\b/);
		expect(directives).toMatchObject([
			{
				category: "deployment",
				rationaleIds: ["d-0", "d-1", "d-2"],
				evidenceCount: 3,
				successRate: 1,
			},
			{
				category: "billing",
				rationaleIds: ["b-0", "b-1", "b-2", "b-3"],
				evidenceCount: 4,
				successRate: 0.75,
			},
		]);
	});

	it("drops unknown IDs and conflicting duplicates without losing valid directives", async () => {
		const log = vi.fn<(msg: string) => void>();
		const llm = makeLlm([
			{
				patternId: "P1",
				strength: "always",
				directive: "Always deploy the widget bundle to staging first",
			},
			{
				patternId: "P1",
				strength: "never",
				directive: "Never deploy the widget bundle to staging",
			},
			{
				patternId: "P9",
				strength: "always",
				directive: "Always do something invented",
			},
			{
				patternId: "P3",
				strength: "always",
				directive: "Always reconcile the invoice ledger before charging",
			},
		]);
		const directives = await compile(llm, log);
		expect(directives).toMatchObject([
			{ category: "deployment", strength: "always" },
			{
				category: "billing",
				directive: "Always reconcile the invoice ledger before charging",
			},
		]);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("P9"));
		expect(log).toHaveBeenCalledWith(expect.stringContaining("P1"));
	});

	it("no directive carries a usable pattern id → falls back rather than returning nothing", async () => {
		const llm = makeLlm([
			{
				strength: "always",
				directive: "Always deploy the widget bundle to staging first",
			},
		]);
		const directives = await compile(llm);

		expect(directives.map((d) => d.rationaleIds)).toEqual([
			["d-0", "d-1", "d-2"],
			["a-0", "a-1", "a-2"],
			["b-0", "b-1", "b-2", "b-3"],
		]);
	});
});
