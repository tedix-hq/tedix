import { describe, expect, it, vi } from "vite-plus/test";
import { withModelFallback } from "./model-fallback";
import { OwnProviderFailedError } from "@tedix/api-contract/schemas/model-fallback";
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
			OwnProviderFailedError,
		);
		expect(f.second).not.toHaveBeenCalled();
		expect(f.record).not.toHaveBeenCalled();
	});
	it.each([
		[401, "invalid x-api-key", "key_rejected"],
		[400, "API key not valid. Please pass a valid API key.", "key_rejected"],
		[
			400,
			"Your credit balance is too low to access the API.",
			"balance_exhausted",
		],
		[429, "Your prepayment credits are depleted.", "balance_exhausted"],
		[429, "This request would exceed your rate limit.", "rate_limited"],
		[undefined, "fetch failed", "unavailable"],
	])(
		"names an own provider failure %s %s and calls nothing else",
		async (statusCode, message, failure) => {
			const f = fixture(
				async () => {
					throw Object.assign(new Error(message), { statusCode });
				},
				undefined,
				{ from: "tenant", to: "tedix", tedixIncluded: false },
			);
			await expect(f.model.doGenerate()).rejects.toMatchObject({ failure });
			expect(f.second).not.toHaveBeenCalled();
		},
	);
	it("does not blame the key for Tedix's own refusal", async () => {
		const refusal = Object.assign(new Error("Unavailable"), { status: 403 });
		const f = fixture(
			async () => {
				throw refusal;
			},
			undefined,
			{ from: "tenant", to: "tedix", tedixIncluded: false },
		);
		await expect(f.model.doGenerate()).rejects.toBe(refusal);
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
