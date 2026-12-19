import { releaseOnExit } from "@tedix/worker-kit/rpc-lifetime";
import type {
	CatalogAiSearchInstance,
	CatalogAiSearchNamespace,
	CatalogAppVectorInput,
	CatalogVectorMetadata,
} from "./catalog-vector-types";

const CATALOG_METADATA_FIELDS = [
	"id",
	"slug",
	"name",
	"source",
	"connectorType",
] as const;

/** Instance name within the AI Search namespace */
const AI_SEARCH_INSTANCE_NAME = "catalog";

/**
 * Get the AI Search instance for catalog search.
 * Returns null if the AI_SEARCH binding is not configured (graceful degradation).
 * The instance is an RPC stub in workerd: the caller releases it when done.
 */
export function createCatalogVectorClient(env: {
	AI_SEARCH?: CatalogAiSearchNamespace;
}): CatalogAiSearchInstance | null {
	if (!env.AI_SEARCH) {
		console.warn("[Catalog Vector] Not configured — missing AI_SEARCH binding");
		return null;
	}
	return env.AI_SEARCH.get(AI_SEARCH_INSTANCE_NAME);
}

export async function getOrCreateCatalogVectorClient(env: {
	AI_SEARCH?: CatalogAiSearchNamespace;
}): Promise<CatalogAiSearchInstance | null> {
	if (!env.AI_SEARCH) {
		console.warn("[Catalog Vector] Not configured — missing AI_SEARCH binding");
		return null;
	}

	const client = env.AI_SEARCH.get(AI_SEARCH_INSTANCE_NAME);
	try {
		await client.info();
		return client;
	} catch (error) {
		// The caller never sees this handle, so release it here.
		using _released = releaseOnExit(client);
		const message = error instanceof Error ? error.message : String(error);
		if (!message.includes("ai_search_not_found")) {
			throw error;
		}
		console.log(
			`[Catalog Vector] Creating AI Search instance ${AI_SEARCH_INSTANCE_NAME}`,
		);
		return env.AI_SEARCH.create({
			id: AI_SEARCH_INSTANCE_NAME,
			index_method: { vector: true, keyword: true },
			custom_metadata: CATALOG_METADATA_FIELDS.map((fieldName) => ({
				field_name: fieldName,
				data_type: "text",
			})),
		});
	}
}

// ============================================================================
// Searchable Text
// ============================================================================

/**
 * Build searchable text from a catalog app for indexing.
 * Concatenates key fields that users would search for.
 */
function buildSearchableText(app: CatalogAppVectorInput): string {
	const parts: string[] = [];

	if (app.name) parts.push(app.name);
	if (app.description) parts.push(app.description);
	if (app.modelDescription) parts.push(app.modelDescription);
	if (app.developer) parts.push(app.developer);

	if (app.categories && app.categories.length > 0) {
		parts.push(app.categories.join(" "));
	}
	if (app.category) {
		parts.push(app.category);
	}

	if (app.keywordsForDiscovery && app.keywordsForDiscovery.length > 0) {
		parts.push(app.keywordsForDiscovery.join(" "));
	}
	if (app.keywordsForTriggering && app.keywordsForTriggering.length > 0) {
		parts.push(app.keywordsForTriggering.join(" "));
	}

	if (app.seoDescription) parts.push(app.seoDescription);

	return parts.join(" ").substring(0, 4000); // Limit to 4000 chars
}

/**
 * Build metadata object for a catalog app.
 */
function buildMetadata(app: CatalogAppVectorInput): CatalogVectorMetadata {
	return {
		id: app.id,
		slug: app.slug ?? "",
		name: app.name,
		source: app.source ?? "",
		connectorType: app.connectorType,
	};
}

async function ensureCatalogMetadataSchema(
	client: CatalogAiSearchInstance,
): Promise<void> {
	const info = await client.info();
	const existing = new Set(
		(info.custom_metadata ?? [])
			.map((field) => field.field_name)
			.filter((field): field is string => typeof field === "string"),
	);

	if (CATALOG_METADATA_FIELDS.every((field) => existing.has(field))) {
		return;
	}

	await client.update({
		custom_metadata: CATALOG_METADATA_FIELDS.map((fieldName) => ({
			field_name: fieldName,
			data_type: "text",
		})),
	});
}

// ============================================================================
// Upsert Operations
// ============================================================================

/**
 * Upsert a single catalog app into the AI Search index.
 * Uploads the app as a text document with structured metadata.
 * Uses fire-and-forget upload (no polling) for speed.
 */
export async function upsertCatalogApp(
	client: CatalogAiSearchInstance,
	app: CatalogAppVectorInput,
): Promise<string> {
	const itemKey = `catalog:${app.id}`;
	const searchableText = buildSearchableText(app);
	const metadata = buildMetadata(app);

	await ensureCatalogMetadataSchema(client);
	await client.items.upload(`${itemKey}.txt`, searchableText, { metadata });

	return itemKey;
}

/** Retry only provider throttling, using stable item keys. */
export async function bulkUpsertCatalogApps(
	client: CatalogAiSearchInstance,
	apps: CatalogAppVectorInput[],
): Promise<{ upserted: number; failed: number }> {
	if (apps.length === 0) return { upserted: 0, failed: 0 };
	await ensureCatalogMetadataSchema(client);
	let upserted = 0;
	let failed = 0;
	for (const app of apps) {
		for (let attempt = 0; ; attempt++) {
			try {
				await client.items.upload(
					`catalog:${app.id}.txt`,
					buildSearchableText(app),
					{
						metadata: buildMetadata(app),
					},
				);
				upserted++;
				break;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const status =
					typeof error === "object" && error !== null && "status" in error
						? error.status
						: undefined;
				const throttled =
					status === 429 || /rate.?limit|too many requests/i.test(message);
				if (attempt < 3 && throttled) {
					// Cloudflare's binding may expose only the message, without HTTP headers.
					await new Promise((resolve) =>
						setTimeout(resolve, 2000 * 2 ** attempt),
					);
					continue;
				}
				// Stop a throttled page instead of spending its whole deadline retrying every item.
				if (throttled) throw error;
				failed++;
				console.error("[Catalog Vector] Upload failed", {
					id: app.id,
					error: message,
				});
				break;
			}
		}
	}
	return { upserted, failed };
}

// ============================================================================
// Delete Operations
// ============================================================================

/**
 * Remove a catalog app from the AI Search index.
 * Looks up the item by key name and deletes it.
 */
export async function deleteCatalogApp(
	client: CatalogAiSearchInstance,
	id: string,
): Promise<void> {
	const itemKey = `catalog:${id}`;
	// List items matching this key to find the item ID
	const items = await client.items.list({
		search: `${itemKey}.txt`,
		per_page: 1,
	});
	const first = items.result[0];
	if (first) {
		await client.items.delete(first.id);
	}
}

/**
 * Batch remove catalog apps from the AI Search index.
 */
export async function batchDeleteCatalogApps(
	client: CatalogAiSearchInstance,
	ids: string[],
): Promise<void> {
	if (ids.length === 0) return;

	// Delete in parallel, best-effort
	await Promise.allSettled(ids.map((id) => deleteCatalogApp(client, id)));
}
