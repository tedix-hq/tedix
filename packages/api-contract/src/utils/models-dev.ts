import type {
	ModelsDevModel,
	ModelsDevProviderId,
} from "../schemas/models-dev";
import type { RunnerProviderApiKey } from "../schemas/runner-policy";
import type { RunnerProvider } from "../schemas/runner-providers";

/** Price-list and vendor names that read a models.dev provider's models. */
const NAME_TO_MODELS_DEV: Record<string, ModelsDevProviderId> = {
	anthropic: "anthropic",
	openai: "openai",
	azure: "azure-openai",
	"azure-openai": "azure-openai",
	"aws-bedrock": "aws-bedrock",
	openrouter: "openrouter",
	"workers-ai": "workers-ai",
	cloudflare: "workers-ai",
	google: "google",
	"google-vertex": "google-vertex",
};

/** The models.dev catalog to use for a configured provider. */
export function modelsDevProviderFor(
	provider: Pick<
		RunnerProvider,
		"apiKey" | "gateway" | "priceList" | "vendor" | "chatProviders"
	>,
): ModelsDevProviderId | null {
	if (provider.gateway?.type === "openai-compatible") {
		const upstream = modelsDevProviderForOrigin(provider.gateway.baseUrl);
		if (upstream) return upstream;
	}
	const candidates = [
		provider.apiKey?.vendor,
		provider.priceList?.provider,
		provider.vendor,
		...(provider.chatProviders ?? []),
	];
	for (const candidate of candidates) {
		if (candidate && Object.hasOwn(NAME_TO_MODELS_DEV, candidate))
			return NAME_TO_MODELS_DEV[candidate]!;
	}
	return null;
}

/** Look up an Azure deployment by its configured base model. */
export function modelsDevModelIdForApiKey(
	key:
		| Pick<RunnerProviderApiKey, "vendor" | "deployment" | "baseModel">
		| undefined,
	modelId: string,
): string {
	return key?.vendor === "azure-openai" && key.deployment === modelId
		? (key.baseModel ?? modelId)
		: modelId;
}

/** Match supported providers by their upstream endpoint. */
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
	if (host.endsWith(".openai.azure.com")) return "azure-openai";
	if (host === "generativelanguage.googleapis.com") return "google";
	if (/^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/.test(host))
		return "google-vertex";
	if (host === "openrouter.ai" || host.endsWith(".openrouter.ai"))
		return "openrouter";
	if (
		/^bedrock-runtime[.-].*\.amazonaws\.com$/.test(host) ||
		/^bedrock-mantle\.[a-z0-9-]+\.api\.aws$/.test(host)
	)
		return "aws-bedrock";
	return null;
}

/** Prefer exact ids. Only Bedrock uses a regional inference profile as a model alias. */
const BEDROCK_REGION_PREFIX = /^(?:us|eu|apac|global|us-gov|jp|au)\./;

/** Index a snapshot once so model lists need no full catalog scan per row. */
export function indexModelsDev<
	T extends Pick<ModelsDevModel, "provider" | "modelId">,
>(catalog: readonly T[]) {
	const providers = new Map<ModelsDevProviderId, Map<string, T>>();
	for (const model of catalog) {
		let models = providers.get(model.provider);
		if (!models) {
			models = new Map();
			providers.set(model.provider, models);
		}
		models.set(model.modelId, model);
	}
	function get(provider: string, modelId: string) {
		const source = NAME_TO_MODELS_DEV[provider];
		if (!source) return undefined;
		const models = providers.get(source);
		return (
			models?.get(modelId) ??
			(source === "aws-bedrock"
				? models?.get(modelId.replace(BEDROCK_REGION_PREFIX, ""))
				: undefined)
		);
	}
	return {
		get,
		// Missing or empty provider snapshots say nothing about retirement.
		isRetired(provider: string, modelId: string) {
			const source = NAME_TO_MODELS_DEV[provider];
			return !!source && providers.has(source) && !get(provider, modelId);
		},
	};
}

/** "200K context" / "1M context". */
export function formatContextTokens(tokens: number | null): string | null {
	if (!tokens) return null;
	if (tokens < 1_000) return `${tokens} context`;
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
	const usd = (value: number) =>
		value > 0 && value < 0.0001 ? "<$0.0001" : `$${Number(value.toFixed(6))}`;
	return `${usd(model.inputUsdPerMillion)} in / ${usd(model.outputUsdPerMillion)} out per 1M tokens`;
}
