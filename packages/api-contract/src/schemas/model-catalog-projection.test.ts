import { describe, expect, it } from "vite-plus/test";
import { modelCatalogEntry } from "../test/model-catalog";
import { evaluateModelCatalog } from "./model-catalog-projection";

describe("evaluateModelCatalog spend limit", () => {
	it("denies only the models whose provider is over its limit, with the reason", () => {
		const entries = [
			modelCatalogEntry("azure-openai/sample-economy"),
			modelCatalogEntry("azure-openai/sample-frontier"),
		];
		const models = evaluateModelCatalog(entries, {
			wiredProviders: new Set(["azure-openai"]),
			entitlement: {
				configured: true,
				active: true,
				status: "active",
				code: null,
			},
			tedi: null,
			callerAuthorityModelRefs: null,
			spendLimitReached: new Map([
				[entries[0]!.ref, { detail: "Azure reached its monthly spend limit." }],
			]),
		});
		expect(models[0]).toMatchObject({
			allowed: false,
			deniedBy: {
				filter: "provider_spend_limit",
				detail: "Azure reached its monthly spend limit.",
			},
		});
		expect(models[1]?.allowed).toBe(true);
	});
});
