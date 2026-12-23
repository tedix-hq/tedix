import { expect, it } from "vite-plus/test";
import { modelCatalogEntry } from "../test/model-catalog";
import { evaluateModelCatalog } from "./model-catalog-projection";

it("denies only the model ref marked over its spend limit", () => {
	const economy = modelCatalogEntry("azure-openai/sample-economy");
	const frontier = modelCatalogEntry("azure-openai/sample-frontier");
	const detail = "Monthly budget exhausted";
	const models = evaluateModelCatalog([economy, frontier], {
		wiredProviders: new Set(["azure-openai"]),
		entitlement: {
			configured: true,
			active: true,
			status: "active",
			code: null,
		},
		tedi: null,
		callerAuthorityModelRefs: null,
		spendLimitReached: new Map([[economy.ref, { detail }]]),
	});
	expect(models).toMatchObject([
		{
			ref: economy.ref,
			allowed: false,
			deniedBy: { filter: "provider_spend_limit", detail },
		},
		{ ref: frontier.ref, allowed: true },
	]);
});
