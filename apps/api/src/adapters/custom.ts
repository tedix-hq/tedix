/**
 * Custom REST API Adapter
 *
 * Generic adapter for connecting to custom REST APIs with configurable
 * authentication and response transformation. Supports apps that have
 * their own APIs (like a marketplace or exchange).
 *
 * Features:
 * - Multiple authentication methods (bearer, api_key, basic, oauth2)
 * - JSONPath-like field mappings for response transformation
 * - Configurable endpoints for search, detail, categories
 * - Pagination support
 * - Request/response timeout handling
 *
 * @module @tedix/api/adapters/custom
 */

import { ORPCError } from "@orpc/server";
import type {
	AppAdapter,
	CustomAdapterConfig,
} from "@tedix/db/schema/adapters";
import { isCustomConfig } from "@tedix/db/schema/adapters";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import {
	type AdapterContext,
	type AdapterResult,
	BaseAdapter,
	type SearchOptions,
} from "./base";
import { hasMoreResults } from "./custom-adapter-pagination";
import { getByPath } from "./custom-adapter-paths";
import {
	DEFAULT_TIMEOUT,
	buildHeaders,
	buildSearchUrl,
	makeRequest,
} from "./custom-adapter-request";
import {
	extractRawItems,
	parseResponse,
	readCustomAdapterResponseText,
	transformToLayoutItem,
} from "./custom-adapter-response";

// =============================================================================
// FIELD MAPPING TYPES
// =============================================================================

/**
 * Field mappings configuration for transforming API responses to LayoutItem
 * Stored in app_adapters.field_mappings column
 *
 * Keys are LayoutItem field paths, values are JSONPath-like source paths
 *
 * @example
 * {
 *   "id": "data.id",
 *   "title": "data.name",
 *   "price.amount": "data.price.value",
 *   "price.currency": "data.price.currency",
 *   "image": "data.images[0].url"
 * }
 */
export type FieldMappings = Record<string, string>;

// =============================================================================
// CUSTOM ADAPTER
// =============================================================================

/**
 * Custom REST API Adapter Implementation
 *
 * Connects to any REST API with configurable authentication and field mappings.
 * Transforms API responses to LayoutItem format for unified widget rendering.
 *
 * @example
 * ```typescript
 * // D1 adapter config:
 * {
 *   adapterType: "custom",
 *   config: {
 *     baseUrl: "https://api.example.com",
 *     endpoints: { search: "/v1/listings/search" },
 *     auth: { type: "bearer", token: "xxx" },
 *     itemsPath: "data.results",
 *     totalPath: "meta.total"
 *   }
 * }
 *
 * // D1 field_mappings:
 * {
 *   "id": "listing_id",
 *   "title": "listing_name",
 *   "price.amount": "pricing.value",
 *   "price.currency": "pricing.currency"
 * }
 * ```
 */
export class CustomAdapter extends BaseAdapter {
	readonly name = "custom";
	readonly description = "Custom REST API integration";
	readonly supportedMarkets: string[] = [];

	/** Typed Custom-specific configuration */
	private readonly customConfig: CustomAdapterConfig;

	/** Field mappings from D1 */
	private readonly fieldMappings: FieldMappings;

	constructor(adapterConfig: AppAdapter) {
		super(adapterConfig);

		if (!isCustomConfig(adapterConfig.config)) {
			throw new Error("Invalid Custom adapter configuration");
		}

		this.customConfig = adapterConfig.config;
		this.fieldMappings = (adapterConfig.fieldMappings as FieldMappings) ?? {};
	}

	/**
	 * Search for items via the custom REST API
	 */
	async search(
		query: string,
		options: SearchOptions,
		ctx: AdapterContext,
	): Promise<AdapterResult> {
		const startTime = Date.now();

		// Validate configuration
		if (!this.customConfig.baseUrl) {
			return this.createErrorResult(
				"Custom adapter baseUrl not configured",
				"missing_base_url",
			);
		}

		const searchEndpoint = this.customConfig.endpoints?.search;
		if (!searchEndpoint) {
			return this.createErrorResult(
				"Custom adapter search endpoint not configured",
				"missing_search_endpoint",
			);
		}

		try {
			// Build request URL
			const url = buildSearchUrl(this.customConfig, query, options);

			// Build request headers
			const headers = await buildHeaders(this.customConfig, ctx);

			// Make request
			const response = await makeRequest(url, {
				method: "GET",
				headers,
				timeout: this.customConfig.timeout ?? DEFAULT_TIMEOUT,
				signal: ctx.signal,
			});

			if (!response.ok) {
				const errorText = await readCustomAdapterResponseText(response).catch(
					(error: unknown) => {
						if (error instanceof ORPCError) throw error;
						return "Unknown error";
					},
				);
				return this.createErrorResult(
					`API error: ${response.status} - ${errorText}`,
					`http_${response.status}`,
					Date.now() - startTime,
				);
			}

			// Parse response
			const data = await parseResponse(response, this.customConfig);

			// Extract items array from response
			const rawItems = extractRawItems(data, this.customConfig);

			if (!Array.isArray(rawItems)) {
				return this.createSuccessResult([], {
					totalResults: 0,
					hasMore: false,
					responseTimeMs: Date.now() - startTime,
					meta: { query, cached: false },
				});
			}

			// Transform items to LayoutItem format
			const items = rawItems
				.map((rawItem) => this.toLayoutItem(rawItem))
				.filter((item): item is LayoutItem => item !== null);

			// Extract total count if configured
			const totalPath = this.customConfig.totalPath;
			const totalFromPath = totalPath ? getByPath(data, totalPath) : undefined;
			const totalResults =
				typeof totalFromPath === "number" && Number.isFinite(totalFromPath)
					? totalFromPath
					: items.length;

			return this.createSuccessResult(items, {
				totalResults,
				hasMore: hasMoreResults(totalResults, options, items.length),
				responseTimeMs: Date.now() - startTime,
				meta: { query, cached: false },
			});
		} catch (error) {
			return this.createErrorResult(
				error instanceof Error ? error.message : "Unknown error",
				error instanceof ORPCError && error.code === "BAD_GATEWAY"
					? error.code
					: "request_failed",
				Date.now() - startTime,
			);
		}
	}

	/**
	 * Get a single item by ID
	 */
	async getById(id: string, ctx: AdapterContext): Promise<LayoutItem | null> {
		if (!this.customConfig.baseUrl) {
			return null;
		}

		const detailEndpoint = this.customConfig.endpoints?.detail;
		if (!detailEndpoint) {
			return null;
		}

		try {
			const encodedId = encodeURIComponent(id);
			const path = detailEndpoint
				.replaceAll(":id", encodedId)
				.replaceAll("{id}", encodedId);
			const baseUrl = new URL(this.customConfig.baseUrl);
			const url = new URL(path, baseUrl);
			if (url.origin !== baseUrl.origin) {
				return null;
			}

			const headers = await buildHeaders(this.customConfig, ctx);

			const response = await makeRequest(url.toString(), {
				method: "GET",
				headers,
				timeout: this.customConfig.timeout ?? DEFAULT_TIMEOUT,
				signal: ctx.signal,
			});

			if (!response.ok) {
				return null;
			}

			const data = await parseResponse(response, this.customConfig);

			// For detail endpoint, the response might be the item directly
			// or wrapped in a data object
			const rawItem =
				this.customConfig.itemsPath && typeof data === "object" && data !== null
					? getByPath(data, this.customConfig.itemsPath)
					: data;

			return this.toLayoutItem(rawItem);
		} catch {
			return null;
		}
	}

	/**
	 * Get available categories
	 */
	async getCategories(
		ctx: AdapterContext,
	): Promise<Array<{ id: string; name: string; count?: number }>> {
		const categoriesEndpoint = this.customConfig.endpoints?.categories;
		if (!this.customConfig.baseUrl || !categoriesEndpoint) {
			return [];
		}

		try {
			const url = new URL(categoriesEndpoint, this.customConfig.baseUrl);
			const headers = await buildHeaders(this.customConfig, ctx);

			const response = await makeRequest(url.toString(), {
				method: "GET",
				headers,
				timeout: this.customConfig.timeout ?? DEFAULT_TIMEOUT,
				signal: ctx.signal,
			});

			if (!response.ok) {
				return [];
			}

			const data = await parseResponse(response, this.customConfig);

			// Try to extract categories from response
			const rawCategories = Array.isArray(data)
				? data
				: ((getByPath(data, "data") as unknown[]) ??
					(getByPath(data, "categories") as unknown[]) ??
					[]);

			if (!Array.isArray(rawCategories)) {
				return [];
			}

			const categories: Array<{ id: string; name: string; count?: number }> =
				[];

			for (const cat of rawCategories) {
				if (typeof cat === "object" && cat !== null) {
					const catObj = cat as Record<string, unknown>;
					const id = String(catObj.id ?? catObj._id ?? "");
					const name = String(catObj.name ?? catObj.title ?? "");
					if (id && name) {
						categories.push({
							id,
							name,
							count:
								typeof catObj.count === "number" ? catObj.count : undefined,
						});
					}
				}
			}

			return categories;
		} catch {
			return [];
		}
	}

	/**
	 * Health check - verify API connectivity
	 */
	async healthCheck(ctx: AdapterContext): Promise<{
		healthy: boolean;
		latencyMs?: number;
		error?: string;
	}> {
		const startTime = Date.now();

		if (!this.customConfig.baseUrl) {
			return { healthy: false, error: "Base URL not configured" };
		}

		try {
			// Try a simple search or categories request
			const endpoint =
				this.customConfig.endpoints?.categories ??
				this.customConfig.endpoints?.search;
			if (!endpoint) {
				return { healthy: false, error: "No endpoints configured" };
			}

			let url: URL;
			if (endpoint === this.customConfig.endpoints?.search) {
				// For search endpoint, add a minimal query
				url = new URL(endpoint, this.customConfig.baseUrl);
				url.searchParams.set("q", "test");
				url.searchParams.set("limit", "1");
			} else {
				url = new URL(endpoint, this.customConfig.baseUrl);
			}

			const headers = await buildHeaders(this.customConfig, ctx);

			const response = await makeRequest(url.toString(), {
				method: "GET",
				headers,
				timeout: 5000,
				signal: ctx.signal,
			});

			return {
				healthy: response.ok,
				latencyMs: Date.now() - startTime,
				error: response.ok ? undefined : `HTTP ${response.status}`,
			};
		} catch (error) {
			return {
				healthy: false,
				latencyMs: Date.now() - startTime,
				error: error instanceof Error ? error.message : "Unknown error",
			};
		}
	}

	private toLayoutItem(rawItem: unknown): LayoutItem | null {
		return transformToLayoutItem(rawItem, this.fieldMappings, {
			name: this.name,
			id: this.id,
			appId: this.appId,
		});
	}
}
