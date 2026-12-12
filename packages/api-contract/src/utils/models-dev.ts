import type {
	ModelsDevModel,
	ModelsDevProviderId,
} from "../schemas/models-dev";
import type { RunnerProvider } from "../schemas/runner-policy";

/** Price-list and vendor names that read a models.dev provider's models. */
const NAME_TO_MODELS_DEV: Record<string, ModelsDevProviderId> = {
	anthropic: "anthropic",
	openai: "openai",
	"aws-bedrock": "aws-bedrock",
	openrouter: "openrouter",
	google: "google",
};

/**
 * The models.dev provider a provider instance lists models from, or null when
 * models.dev has no list for it (for example Azure deployments, which are
 * named by the organization).
 */
export function modelsDevProviderFor(
	provider: Pick<
		RunnerProvider,
		"apiKey" | "gateway" | "priceList" | "vendor" | "chatProviders"
	>,
): ModelsDevProviderId | null {
	if (
		provider.gateway?.type === "openai-compatible" &&
		new URL(provider.gateway.baseUrl).hostname.endsWith("openrouter.ai")
	)
		return "openrouter";
	const candidates = [
		provider.apiKey?.vendor,
		provider.priceList?.provider,
		provider.vendor,
		...(provider.chatProviders ?? []),
	];
	for (const candidate of candidates) {
		const found = candidate ? NAME_TO_MODELS_DEV[candidate] : undefined;
		if (found) return found;
	}
	return null;
}

/** The models.dev provider behind a vendor endpoint's origin, when models.dev lists that vendor. */
export function modelsDevProviderForOrigin(
	origin: string,
): ModelsDevProviderId | null {
	let host: string;
	try {
		host = new URL(origin).hostname;
	} catch {
		return null;
	}
	if (host === "api.anthropic.com") return "anthropic";
	if (host === "api.openai.com") return "openai";
	if (host === "generativelanguage.googleapis.com") return "google";
	if (host === "openrouter.ai" || host.endsWith(".openrouter.ai"))
		return "openrouter";
	if (
		/^bedrock-runtime[.-].*\.amazonaws\.com$/.test(host) ||
		/^bedrock-mantle\.[a-z0-9-]+\.api\.aws$/.test(host)
	)
		return "aws-bedrock";
	return null;
}

/**
 * True when models.dev lists models for this provider but no longer lists this
 * one, so a vendor may have retired it. False while the catalog has no models
 * for the provider (not synced yet), so an empty sync never flags everything.
 */
export function isModelsDevRetired(
	catalog: readonly Pick<ModelsDevModel, "provider" | "modelId">[],
	provider: string,
	modelId: string,
): boolean {
	const source = NAME_TO_MODELS_DEV[provider];
	if (!source) return false;
	const listed = catalog.filter((model) => model.provider === source);
	if (listed.length === 0) return false;
	const ids = new Set([modelId, modelId.replace(BEDROCK_REGION_PREFIX, "")]);
	return !listed.some((model) => ids.has(model.modelId));
}

/** Regional inference-profile prefixes Bedrock puts before a model id ("us.anthropic..."). */
const BEDROCK_REGION_PREFIX = /^(?:us|eu|apac|global|us-gov|jp|au)\./;

/** "200K context" / "1M context". */
export function formatContextTokens(tokens: number | null): string | null {
	if (!tokens) return null;
	if (tokens >= 1_000_000)
		return `${Number((tokens / 1_000_000).toFixed(1))}M context`;
	return `${Math.round(tokens / 1000)}K context`;
}

/** "$3 in / $15 out per 1M tokens", or null when models.dev lists no price. */
export function formatModelsDevPrice(
	model: Pick<ModelsDevModel, "inputUsdPerMillion" | "outputUsdPerMillion">,
): string | null {
	if (model.inputUsdPerMillion === null || model.outputUsdPerMillion === null)
		return null;
	const usd = (value: number) => `$${Number(value.toFixed(4))}`;
	return `${usd(model.inputUsdPerMillion)} in / ${usd(model.outputUsdPerMillion)} out per 1M tokens`;
}
