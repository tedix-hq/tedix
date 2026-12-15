import type {
	ModelsDevCatalog,
	ModelsDevModel,
	ModelsDevProviderId,
} from "@tedix/api-contract/schemas/models-dev";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	getLatestModelsDevSnapshot,
	listModelsDevModels,
	listModelsDevModelsById,
} from "@tedix/db/queries/models-dev";
import {
	computeCost,
	type ProviderTokenUsage,
} from "@tedix/db/utils/model-pricing";
import { modelsDevProviderForOrigin } from "@tedix/api-contract/utils/models-dev";

type ModelsDevModelRow = Awaited<
	ReturnType<typeof listModelsDevModels>
>[number];

const usd = (micros: number | null) => (micros === null ? null : micros / 1e6);

function efforts(json: string | null): string[] {
	if (!json) return [];
	try {
		const parsed: unknown = JSON.parse(json);
		return Array.isArray(parsed)
			? parsed.filter((v): v is string => typeof v === "string")
			: [];
	} catch {
		return [];
	}
}

export function toModelsDevModel(row: ModelsDevModelRow): ModelsDevModel {
	return {
		provider: row.provider as ModelsDevProviderId,
		modelId: row.modelId,
		name: row.name,
		contextTokens: row.contextTokens,
		outputTokens: row.outputTokens,
		imageInput: row.imageInput,
		reasoning: row.reasoning,
		toolCall: row.toolCall,
		fileInput: row.fileInput,
		reasoningEfforts: efforts(row.reasoningEfforts),
		inputUsdPerMillion: usd(row.inputMicrousdPerMillion),
		outputUsdPerMillion: usd(row.outputMicrousdPerMillion),
		cacheReadUsdPerMillion: usd(row.cacheReadMicrousdPerMillion),
		cacheWriteUsdPerMillion: usd(row.cacheWriteMicrousdPerMillion),
	};
}

/** The newest snapshot's models, optionally narrowed to some providers. */
export async function loadModelsDevCatalog(
	db: DbQueryClient,
	providers?: readonly ModelsDevProviderId[],
): Promise<ModelsDevCatalog> {
	const snapshot = await getLatestModelsDevSnapshot(db);
	if (!snapshot) return { version: null, fetchedAt: null, models: [] };
	const rows = await listModelsDevModels(db, { version: snapshot.version });
	return {
		version: snapshot.version,
		fetchedAt: snapshot.fetchedAt,
		models: rows
			.filter(
				(row) =>
					!providers?.length ||
					providers.includes(row.provider as ModelsDevProviderId),
			)
			.map(toModelsDevModel)
			.sort(
				(a, b) =>
					a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name),
			),
	};
}

/** Regional inference-profile prefixes Bedrock puts before a model id ("us.anthropic..."). */
const BEDROCK_REGION_PREFIX = /^(?:us|eu|apac|global|us-gov|jp|au)\./;

/**
 * The estimated cost of one call on an organization's own key, priced from the
 * newest models.dev snapshot. Null when the endpoint or model is not in it or
 * the usage is unusable; a published rate is never consulted here, so callers
 * use this only when none exists.
 */
export async function estimateModelsDevCost(
	db: DbQueryClient,
	identity: { providerOrigin: string; modelId: string },
	usage: ProviderTokenUsage,
): Promise<{ costUsd: number; rateVersionId: string } | null> {
	const provider = modelsDevProviderForOrigin(identity.providerOrigin);
	if (!provider) return null;
	const snapshot = await getLatestModelsDevSnapshot(db);
	if (!snapshot) return null;
	const modelIds = new Set([
		identity.modelId,
		identity.modelId.replace(BEDROCK_REGION_PREFIX, ""),
	]);
	const rows = await listModelsDevModelsById(db, {
		version: snapshot.version,
		provider,
		modelIds: [...modelIds],
	});
	for (const modelId of modelIds) {
		const row = rows.find((row) => row.modelId === modelId);
		if (
			!row ||
			row.inputMicrousdPerMillion === null ||
			row.outputMicrousdPerMillion === null
		)
			continue;

		const costUsd = computeCost(
			{
				inputMicrousdPerMillion: row.inputMicrousdPerMillion,
				outputMicrousdPerMillion: row.outputMicrousdPerMillion,
				cacheReadMicrousdPerMillion:
					row.cacheReadMicrousdPerMillion ?? row.inputMicrousdPerMillion,
				cacheWriteMicrousdPerMillion:
					row.cacheWriteMicrousdPerMillion ?? row.inputMicrousdPerMillion,
			},
			usage,
		);
		return costUsd === null
			? null
			: { costUsd, rateVersionId: `models-dev:v${snapshot.version}` };
	}
	return null;
}
