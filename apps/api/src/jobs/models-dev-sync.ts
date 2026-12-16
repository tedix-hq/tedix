/// <reference path="../../worker-configuration.d.ts" />
/**
 * Daily load of the models.dev catalog into a versioned platform snapshot.
 * The Providers page lists models from it and BYOK calls without a published
 * rate are priced from it, so new models need no code change.
 */

import {
	MODELS_DEV_PROVIDER_IDS,
	MODELS_DEV_SOURCE_KEYS,
} from "@tedix/api-contract/schemas/models-dev";
import {
	storeModelsDevSnapshot,
	type ModelsDevModelInput,
} from "@tedix/db/queries/models-dev";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export const MODELS_DEV_API_URL = "https://models.dev/api.json";
const MIN_MODELS_PER_PROVIDER = 5;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

interface RawModel {
	id?: unknown;
	name?: unknown;
	reasoning?: unknown;
	reasoning_options?: unknown;
	tool_call?: unknown;
	attachment?: unknown;
	modalities?: { input?: unknown };
	limit?: { context?: unknown; output?: unknown };
	cost?: {
		input?: unknown;
		output?: unknown;
		cache_read?: unknown;
		cache_write?: unknown;
	};
}

const count = (value: unknown): number | null =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: null;

/** US dollars per million tokens to whole micro-USD, or null when not listed. */
const microusd = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.round(value * 1_000_000)
		: null;

function reasoningEfforts(options: unknown): string[] {
	if (!Array.isArray(options)) return [];
	const efforts = new Set<string>();
	for (const option of options) {
		if (option?.type !== "effort" || !Array.isArray(option.values)) continue;
		for (const value of option.values)
			if (typeof value === "string" && value) efforts.add(value);
	}
	return [...efforts];
}

/** Supported providers' models from models.dev, sorted for a stable digest. */
export function normalizeModelsDev(body: unknown): ModelsDevModelInput[] {
	const rows: ModelsDevModelInput[] = [];
	for (const provider of MODELS_DEV_PROVIDER_IDS) {
		const source = (body as Record<string, { models?: unknown }> | null)?.[
			MODELS_DEV_SOURCE_KEYS[provider]
		];
		const models = source?.models;
		if (!models || typeof models !== "object")
			throw new Error(`models.dev has no ${provider} list`);
		const before = rows.length;
		const seen = new Set<string>();
		for (const [key, raw] of Object.entries(
			models as Record<string, RawModel | null>,
		)) {
			if (!raw || typeof raw !== "object") continue;
			const modelId = typeof raw.id === "string" && raw.id ? raw.id : key;
			if (seen.has(modelId)) continue;
			seen.add(modelId);
			const input = Array.isArray(raw.modalities?.input)
				? raw.modalities.input
				: [];
			const efforts = reasoningEfforts(raw.reasoning_options);
			rows.push({
				provider,
				modelId,
				name: typeof raw.name === "string" && raw.name ? raw.name : modelId,
				contextTokens: count(raw.limit?.context),
				outputTokens: count(raw.limit?.output),
				imageInput: input.includes("image"),
				reasoning: raw.reasoning === true,
				toolCall: raw.tool_call === true,
				fileInput: raw.attachment === true,
				reasoningEfforts: efforts.length ? JSON.stringify(efforts) : null,
				inputMicrousdPerMillion: microusd(raw.cost?.input),
				outputMicrousdPerMillion: microusd(raw.cost?.output),
				cacheReadMicrousdPerMillion: microusd(raw.cost?.cache_read),
				cacheWriteMicrousdPerMillion: microusd(raw.cost?.cache_write),
			});
		}
		if (rows.length - before < MIN_MODELS_PER_PROVIDER)
			throw new Error(`models.dev lists too few ${provider} models`);
	}
	return rows.sort(
		(a, b) =>
			a.provider.localeCompare(b.provider) ||
			a.modelId.localeCompare(b.modelId),
	);
}

export async function runModelsDevSync(
	env: CloudflareEnv,
	fetcher: typeof fetch = fetch,
): Promise<Record<string, number>> {
	const response = await fetcher(MODELS_DEV_API_URL, {
		headers: { accept: "application/json" },
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`models.dev responded with ${response.status}`);
	}
	const bytes = await readBytesCapped(response, MAX_RESPONSE_BYTES);
	if (!bytes) {
		// A declared oversize body is rejected by the reader before it is opened.
		if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
		throw new Error("models.dev response too large");
	}
	const models = normalizeModelsDev(
		JSON.parse(new TextDecoder().decode(bytes)),
	);
	const digest = await sha256Hex(JSON.stringify(models));
	const { coreQueryDb } = await import("@tedix/db/core-store/scope");
	const result = await storeModelsDevSnapshot(coreQueryDb(env), {
		fetchedAt: new Date().toISOString(),
		digest,
		models,
	});
	console.log(
		`[models-dev-sync] version ${result.version} ${result.stored ? "stored" : "unchanged"} (${models.length} models)`,
	);
	return {
		models: models.length,
		version: result.version,
		stored: result.stored ? 1 : 0,
	};
}
