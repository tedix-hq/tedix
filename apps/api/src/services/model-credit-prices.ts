import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { aiCreditsForProviderCost } from "@tedix/api-contract/utils/credit-pricing";
import type { DbClient } from "@tedix/db/client";
import { parseCreditFx } from "@tedix/db/queries/billing/credit-pool";
import { currentStartingModelRates } from "@tedix/db/queries/billing/provider-usage-prices";
import { billingPlanStatement } from "@tedix/db/queries/billing/reservations";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/**
 * Adds what a model costs in Tedix credits, from the published rate and the
 * plan's exchange rate that settlement also uses. A model without exactly one
 * published price gets none, and neither does one the organization pays for.
 */
export async function withCreditPrices(
	db: DbClient,
	organizationId: string,
	models: ModelCatalogModel[],
): Promise<ModelCatalogModel[]> {
	try {
		const [[plan], rates] = await Promise.all([
			billingPlanStatement(db, organizationId),
			currentStartingModelRates(db, new Date().toISOString()),
		]);
		const fx = parseCreditFx(plan?.creditFx);
		if (!fx) return models;
		return models.map((model) => {
			if (model.payer === "tenant" || model.provider === "gateway")
				return model;
			const prices = rates.filter(
				(rate) =>
					rate.provider === model.provider && rate.modelId === model.modelId,
			);
			const [price] = prices;
			if (
				!price ||
				prices.some(
					(other) =>
						other.inputMicrousdPerMillion !== price.inputMicrousdPerMillion ||
						other.outputMicrousdPerMillion !== price.outputMicrousdPerMillion,
				)
			)
				return model;
			return {
				...model,
				creditPrice: {
					inputPerMillion: aiCreditsForProviderCost(
						price.inputMicrousdPerMillion,
						fx.microUsdPerEur,
					),
					outputPerMillion: aiCreditsForProviderCost(
						price.outputMicrousdPerMillion,
						fx.microUsdPerEur,
					),
				},
			};
		});
	} catch (error) {
		// The list still works without prices.
		console.warn("[model-catalog] credit prices unavailable", {
			exception: safeExceptionTopology(error),
		});
		return models;
	}
}
