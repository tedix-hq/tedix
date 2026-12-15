import { MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { generateSmartTestInput } from "./tool-evaluator";

afterEach(() => {
	vi.restoreAllMocks();
});

it("fingerprints prompts and provider errors without logging their bodies", async () => {
	const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
	const secret = "prompt-secret-sk_live_123";
	const model = new MockLanguageModelV3({
		doGenerate: async () => {
			const providerError = new Error(`provider echoed ${secret}`) as Error & {
				body: unknown;
			};
			providerError.body = {
				request: { messages: [{ content: secret }] },
				authorization: `Bearer ${secret}`,
			};
			throw providerError;
		},
	});

	const result = await generateSmartTestInput(
		{ model, attempts: [] },
		{ name: "secret_tool", description: secret },
	);

	expect(result.modelGenerated).toBe(false);
	const serializedLog = JSON.stringify(errorLog.mock.calls);
	expect(serializedLog).not.toContain(secret);
	expect(serializedLog).not.toContain("authorization");
});
