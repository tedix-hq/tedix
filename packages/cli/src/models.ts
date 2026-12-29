import {
	formatContextTokens,
	indexModelsDev,
} from "@tedix/api-contract/utils/models-dev";
import { runsOnOwnAi } from "@tedix/api-contract/schemas/model-fallback";
import {
	creditCostWord,
	modelUnavailableReason,
	modelUse,
} from "@tedix/api-contract/utils/model-guide";
import type { ModelCatalogProjection } from "@tedix/api-contract/schemas/model-catalog-projection";
import type { ModelsDevCatalog } from "@tedix/api-contract/schemas/models-dev";
import { ModelProviderIdSchema } from "@tedix/api-contract/schemas/model-catalog";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import type { GatewayProjectionClient } from "./gateway-projection";
import { stripControlChars } from "./terminal";
import { usageTable as table } from "./usage";

export function modelsHelp(): string {
	return [
		"tedix models — the chat models your organization offers",
		"",
		"  tedix models list [--provider <id>] [--json]",
		"        List the models the chat model picker offers, in the picker's order: what each is",
		"        good for, its context size, its cost per million tokens, whether it is the default,",
		"        and whether it can run now (with the reason when it cannot).",
		"        The cost is in Tedix credits. For a model on your organization's own AI it is the",
		"        provider's price in US dollars, from models.dev or the gateway's settings.",
		"        Context uses the configured size, then models.dev.",
		"        Missing values show —. If the models.dev snapshot could not be loaded, --json returns",
		"        { models: [...], pricingUnavailable: true } instead of the usual array.",
	].join("\n");
}

type CatalogModel = ModelCatalogProjection["models"][number];

export interface ChatModelRow {
	ref: string;
	label: string;
	provider: string;
	/** Plain words on its use; null when the catalog does not say. */
	goodFor: string | null;
	paidBy: "tedix_credits" | "own_ai";
	contextTokens: number | null;
	inputCreditsPerMillion: number | null;
	outputCreditsPerMillion: number | null;
	/** The provider's price, only for a model on the organization's own AI. */
	inputUsdPerMillion: number | null;
	outputUsdPerMillion: number | null;
	default: boolean;
	available: boolean;
	/** Why the model cannot run now; null when it can. */
	unavailableReason: string | null;
}

/**
 * The picker's rows: every allowed model a new chat may pick, plus models a
 * provider spend limit has switched off, which the picker shows disabled.
 */
export function chatModelRows(
	projection: ModelCatalogProjection,
	pricing: ModelsDevCatalog["models"],
): ChatModelRow[] {
	const priced = indexModelsDev(pricing);
	const offered = projection.models.filter(
		(model) =>
			model.selectable &&
			(model.allowed || model.deniedBy?.filter === "provider_spend_limit"),
	);
	// The picker preselects the first allowed model once the person's chat
	// default (or the routed default) is not itself pickable.
	const wanted = projection.personChatModelRef ?? projection.routing.modelRef;
	const defaultRef =
		offered.find((model) => model.allowed && model.ref === wanted)?.ref ??
		offered.find((model) => model.allowed)?.ref ??
		null;
	return offered.map((model: CatalogModel) => {
		const source = model.modelsDev ?? model;
		const listed = priced.get(source.provider, source.modelId);
		// Like the picker, use a listed price only when it has both halves.
		const own = runsOnOwnAi(model.ref, model);
		const price = !own
			? null
			: listed?.inputUsdPerMillion != null && listed.outputUsdPerMillion != null
				? listed
				: model.gatewayPrice;
		const credits = own ? undefined : model.creditPrice;
		return {
			ref: model.ref,
			label: model.label,
			provider: model.provider,
			goodFor: model.presentation?.note ?? modelUse(model),
			paidBy: own ? "own_ai" : "tedix_credits",
			contextTokens: model.contextTokens ?? listed?.contextTokens ?? null,
			inputCreditsPerMillion: credits?.inputPerMillion ?? null,
			outputCreditsPerMillion: credits?.outputPerMillion ?? null,
			inputUsdPerMillion: price?.inputUsdPerMillion ?? null,
			outputUsdPerMillion: price?.outputUsdPerMillion ?? null,
			default: model.ref === defaultRef,
			available: model.allowed,
			unavailableReason: model.allowed
				? null
				: (modelUnavailableReason(model) ?? "Not available"),
		};
	});
}

function cost(row: ChatModelRow): string {
	if (row.paidBy === "own_ai")
		return row.inputUsdPerMillion !== null && row.outputUsdPerMillion !== null
			? `own AI: $${row.inputUsdPerMillion} in / $${row.outputUsdPerMillion} out`
			: "own AI: —";
	if (
		row.inputCreditsPerMillion === null ||
		row.outputCreditsPerMillion === null
	)
		return "Tedix credits, price not listed";
	const price = {
		inputPerMillion: row.inputCreditsPerMillion,
		outputPerMillion: row.outputCreditsPerMillion,
	};
	return `${creditCostWord(price)}: ${price.inputPerMillion} in / ${price.outputPerMillion} out credits`;
}

export function renderRows(rows: ChatModelRow[], provider?: string): string {
	if (!rows.length) {
		return provider === undefined
			? "No chat models are offered."
			: `No chat models from ${provider} are offered.`;
	}
	return table(
		[
			"Model",
			"Good for",
			"Context",
			"Cost per 1M tokens",
			"Default",
			"Available",
		],
		rows.map((row) => [
			stripControlChars(row.ref),
			stripControlChars(row.goodFor ?? "—"),
			formatContextTokens(row.contextTokens)?.replace(/ context$/, "") ?? "—",
			cost(row),
			row.default ? "yes" : "",
			row.available
				? "yes"
				: `no: ${stripControlChars(row.unavailableReason ?? "")}`,
		]),
	);
}

export async function runModelsCommand(
	client: GatewayProjectionClient,
	positionals: string[],
	options: { json: boolean; provider?: string },
): Promise<string> {
	const [verb = "list", extra] = positionals;
	if (verb !== "list" || extra !== undefined) {
		throw new Error("Usage: tedix models list [--provider <id>] [--json]");
	}
	if (options.provider !== undefined) {
		const known = ModelProviderIdSchema.safeParse(options.provider);
		if (!known.success) {
			throw new Error(
				`--provider must be one of ${ModelProviderIdSchema.options.join(", ")}`,
			);
		}
	}
	const result = await resolveCodeResult(
		(page) => client.runCode(page),
		await client.runCode(`async () => {
			const projection = await catalog.list_models({ includeDenied: true });
			let pricing = null;
			try { pricing = await catalog.list_provider_models({}); } catch {}
			return { projection, pricing };
		}`),
	);
	const failures = result.failures ?? [];
	const requiredFailures = failures.filter(
		(failure) => failure.tool !== "catalog.list_provider_models",
	);
	if (requiredFailures.length) {
		throw new Error(innerFailureMessage(requiredFailures));
	}
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const value = result.value as {
		projection?: ModelCatalogProjection;
		pricing?: ModelsDevCatalog | null;
	} | null;
	if (!Array.isArray(value?.projection?.models) || !value.projection.routing) {
		throw new Error("The gateway returned an unexpected model list");
	}
	const pricing = value.pricing?.models;
	const pricingUnavailable = failures.length > 0 || !Array.isArray(pricing);
	const rows = chatModelRows(
		value.projection,
		pricingUnavailable ? [] : pricing,
	).filter(
		(row) =>
			options.provider === undefined || row.provider === options.provider,
	);
	if (options.json) {
		return JSON.stringify(
			pricingUnavailable ? { models: rows, pricingUnavailable } : rows,
			null,
			2,
		);
	}
	const tableOutput = renderRows(rows, options.provider);
	return pricingUnavailable
		? `${tableOutput}\nPrices and context sizes from models.dev could not be loaded.`
		: tableOutput;
}
