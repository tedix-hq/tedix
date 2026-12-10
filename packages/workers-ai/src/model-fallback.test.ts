import { describe, expect, it, vi } from "vite-plus/test";
import { withModelFallback } from "./model-fallback";
import type { ModelFallbackPolicy } from "@tedix/api-contract/schemas/model-fallback";
const a = "azure-openai/gpt-6.1-sol",
	b = "azure-openai/gpt-6-luna";
const policy: ModelFallbackPolicy = {
	version: 1,
	maxTransitions: 1,
	ladder: { [a]: [b] },
};
function fixture(
	generate: () => Promise<unknown>,
	record = vi.fn(async (_step: unknown) => {}),
) {
	const second = vi.fn(async () => ({ text: "fallback" }));
	const load = vi.fn(async () => policy);
	const model = withModelFallback(
		{ provider: "test", modelId: a, doGenerate: generate, doStream: generate },
		{
			primaryRef: a,
			load,
			resolve: async () => ({
				provider: "test",
				modelId: b,
				doGenerate: second,
				doStream: second,
			}),
			record,
		},
	);
	return { model, second, load, record };
}
describe("governed model fallback", () => {
	it("refuses dispatch when the receipt cannot be persisted", async () => {
		const f = fixture(
			async () => {
				throw { statusCode: 402 };
			},
			vi.fn(async () => {
				throw new Error("ledger unavailable");
			}),
		);
		await expect(f.model.doGenerate()).rejects.toThrow("ledger unavailable");
		expect(f.second).not.toHaveBeenCalled();
	});
});
