import * as z from "zod";

/** Tedix provider ids whose models are loaded from models.dev. */
export const MODELS_DEV_PROVIDER_IDS = [
	"anthropic",
	"openai",
	"azure-openai",
	"aws-bedrock",
	"openrouter",
	"workers-ai",
	"google",
	"google-vertex",
] as const;
export const ModelsDevProviderIdSchema = z.enum(MODELS_DEV_PROVIDER_IDS);
export type ModelsDevProviderId = z.infer<typeof ModelsDevProviderIdSchema>;

/** models.dev provider key for each Tedix provider id. */
export const MODELS_DEV_SOURCE_KEYS: Record<ModelsDevProviderId, string> = {
	anthropic: "anthropic",
	openai: "openai",
	"azure-openai": "azure",
	"aws-bedrock": "amazon-bedrock",
	openrouter: "openrouter",
	"workers-ai": "cloudflare-workers-ai",
	google: "google",
	"google-vertex": "google-vertex",
};

const priceSchema = z.number().nonnegative().nullable();

/** One models.dev model. Prices are US dollars per million tokens. */
export const ModelsDevModelSchema = z.strictObject({
	provider: ModelsDevProviderIdSchema,
	modelId: z.string(),
	name: z.string(),
	contextTokens: z.number().int().nullable(),
	outputTokens: z.number().int().nullable(),
	imageInput: z.boolean(),
	reasoning: z.boolean(),
	/** Can call tools. Null until a refresh after Tedix began storing it. */
	toolCall: z.boolean().nullable(),
	/** Accepts files as input (models.dev attachment). Null like toolCall. */
	fileInput: z.boolean().nullable(),
	reasoningEfforts: z.array(z.string()),
	inputUsdPerMillion: priceSchema,
	outputUsdPerMillion: priceSchema,
	cacheReadUsdPerMillion: priceSchema,
	cacheWriteUsdPerMillion: priceSchema,
});
export type ModelsDevModel = z.infer<typeof ModelsDevModelSchema>;

export const ModelsDevCatalogSchema = z.strictObject({
	/** Null until the first scheduled refresh has stored a snapshot. */
	version: z.number().int().nullable(),
	fetchedAt: z.string().nullable(),
	models: z.array(ModelsDevModelSchema),
});
export type ModelsDevCatalog = z.infer<typeof ModelsDevCatalogSchema>;
