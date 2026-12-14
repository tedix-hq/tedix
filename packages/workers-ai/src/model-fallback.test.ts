import { describe, expect, it, vi } from "vite-plus/test";
import { withModelFallback } from "./model-fallback";
import { OwnProviderFallbackStoppedError } from "@tedix/api-contract/schemas/model-fallback";
import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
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
	payers: { from: ModelPayer; to: ModelPayer; tedixIncluded: boolean } = {
		from: "tedix",
		to: "tedix",
		tedixIncluded: false,
	},
) {
	const second = vi.fn(async () => ({ text: "fallback" }));
	const load = vi.fn(async () => policy);
	const model = withModelFallback(
		{ provider: "test", modelId: a, doGenerate: generate, doStream: generate },
		{
			primaryRef: a,
			load,
			payer: (ref) => (ref === a ? payers.from : payers.to),
			tedixIncluded: payers.tedixIncluded,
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
	const fail402 = async () => {
		throw { statusCode: 402 };
	};
	it("stops a failing own provider when the organization chose own providers only", async () => {
		const f = fixture(fail402, undefined, {
			from: "tenant",
			to: "tedix",
			tedixIncluded: false,
		});
		await expect(f.model.doGenerate()).rejects.toBeInstanceOf(
			OwnProviderFallbackStoppedError,
		);
		expect(f.second).not.toHaveBeenCalled();
		expect(f.record).not.toHaveBeenCalled();
	});
	it("moves a failing own provider to Tedix included when allowed and records both payers", async () => {
		const f = fixture(fail402, undefined, {
			from: "tenant",
			to: "tedix",
			tedixIncluded: true,
		});
		await expect(f.model.doGenerate()).resolves.toEqual({ text: "fallback" });
		expect(f.record).toHaveBeenCalledWith(
			expect.objectContaining({ fromPayer: "tenant", toPayer: "tedix" }),
		);
	});
	it("never moves a call Tedix pays for to an own provider", async () => {
		const f = fixture(fail402, undefined, {
			from: "tedix",
			to: "tenant",
			tedixIncluded: true,
		});
		await expect(f.model.doGenerate()).rejects.toEqual({ statusCode: 402 });
		expect(f.second).not.toHaveBeenCalled();
	});
});
