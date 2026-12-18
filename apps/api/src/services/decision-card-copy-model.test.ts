import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ generateText: vi.fn() }));

vi.mock("../lib/traced-ai", () => ({
	tracedAi: { generateText: mocks.generateText },
}));
vi.mock("../rpc/routers/kernel/llm", () => ({
	configuredKernelRouteModel: async () => ({
		model: {},
		modelRef: "workers-ai/@cf/openai/gpt-oss-120b",
	}),
}));

import { runDecisionCardCopyModel } from "./decision-card-copy-model";

const options = (onFailure?: (reason: string) => void) => ({
	orgId: "org",
	maxTokens: 900,
	timeoutMs: 10_000,
	system: "Rewrite",
	onFailure,
});

describe("runDecisionCardCopyModel", () => {
	it("asks for low reasoning and retries once with a larger budget when the answer is empty", async () => {
		mocks.generateText
			.mockResolvedValueOnce({ text: "" })
			.mockResolvedValueOnce({ text: "copy" });
		const onFailure = vi.fn();
		await expect(
			runDecisionCardCopyModel({ env: {} } as never, "src", options(onFailure)),
		).resolves.toBe("copy");
		expect(mocks.generateText).toHaveBeenCalledTimes(2);
		expect(mocks.generateText.mock.calls[0]![0]).toMatchObject({
			maxOutputTokens: 900,
			providerOptions: { workersAi: { reasoningEffort: "low" } },
		});
		expect(mocks.generateText.mock.calls[1]![0]).toMatchObject({
			maxOutputTokens: 1800,
			providerOptions: { workersAi: { reasoningEffort: "low" } },
		});
		expect(onFailure).not.toHaveBeenCalled();
	});

	it("reports an empty answer only after the retry is also empty", async () => {
		mocks.generateText.mockReset().mockResolvedValue({ text: "" });
		const onFailure = vi.fn();
		await expect(
			runDecisionCardCopyModel({ env: {} } as never, "src", options(onFailure)),
		).resolves.toBeNull();
		expect(mocks.generateText).toHaveBeenCalledTimes(2);
		expect(onFailure).toHaveBeenCalledExactlyOnceWith("model_response_empty");
	});
});
