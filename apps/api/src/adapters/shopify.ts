/**
 * Shopify Adapter
 *
 * Adapter implementation for Shopify Storefront API (GraphQL).
 * Queries Shopify stores for product search and transforms results
 * to LayoutItem format.
 *
 * Uses the Storefront API which is optimized for frontend/buyer experiences
 * and doesn't require admin credentials.
 *
 * @module @tedix/api/adapters/shopify
 */

import type {
	AppAdapter,
	ShopifyAdapterConfig,
} from "@tedix/db/schema/adapters";
import { isShopifyConfig } from "@tedix/db/schema/adapters";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import {
	type AdapterContext,
	type AdapterResult,
	BaseAdapter,
	type SearchOptions,
} from "./base";
import { mapSortToShopify, toLayoutItem } from "./shopify-mapping";
import {
	PRODUCT_BY_HANDLE_QUERY,
	PRODUCT_SEARCH_QUERY,
	type ShopifyProductByHandleResponse,
	type ShopifySearchResponse,
} from "./shopify-types";

// =============================================================================
// SHOPIFY API CONSTANTS
// =============================================================================

/** Default API version if not specified */
const DEFAULT_API_VERSION = "2024-01";

/** Default request timeout in ms */
const DEFAULT_TIMEOUT = 10000;

/** Upstream error body characters kept in the returned error string */
const MAX_ERROR_BODY_CHARS = 500;

/** Maximum products per search (Shopify limit) */
const MAX_PRODUCTS_PER_SEARCH = 25;
const DEFAULT_PRODUCTS_PER_SEARCH = 10;

function quoteSearchFilter(value: string): string {
	return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

// =============================================================================
// SHOPIFY ADAPTER
// =============================================================================

/**
 * Shopify Adapter Implementation
 *
 * Connects to Shopify Storefront API (GraphQL) for product search.
 * Works with any Shopify store that has a Storefront access token.
 */
export class ShopifyAdapter extends BaseAdapter {
	readonly name = "shopify";
	readonly description = "Shopify Storefront API integration";
	readonly supportedMarkets = ["*"]; // Works globally

	/** Typed Shopify-specific configuration */
	private readonly shopifyConfig: ShopifyAdapterConfig;

	constructor(adapterConfig: AppAdapter) {
		super(adapterConfig);

		if (!isShopifyConfig(adapterConfig.config)) {
			throw new Error("Invalid Shopify adapter configuration");
		}

		this.shopifyConfig = adapterConfig.config;

		// Validate required config
		if (!this.shopifyConfig.storeDomain) {
			throw new Error("Shopify storeDomain is required");
		}
		// NOTE: storefrontToken is now provided via the adapter bindings system
		// The registry hydrates secrets into the config before the adapter is created
		// If missing, check that a SHOPIFY_STOREFRONT_TOKEN binding is configured
	}

	/**
	 * Get the Storefront API endpoint URL
	 */
	private get apiEndpoint(): string {
		const domain = this.shopifyConfig.storeDomain
			.replace(/^https?:\/\//, "")
			.replace(/\/$/, "");
		const version = this.shopifyConfig.apiVersion ?? DEFAULT_API_VERSION;
		return `https://${domain}/api/${version}/graphql.json`;
	}

	/**
	 * Search for products via Shopify Storefront API
	 */
	async search(
		query: string,
		options: SearchOptions,
		ctx: AdapterContext,
	): Promise<AdapterResult> {
		const startTime = Date.now();

		// Validate query
		if (!query || query.trim().length === 0) {
			return this.createErrorResult(
				"Search query is required",
				"missing_query",
			);
		}

		if (options.offset !== undefined) {
			return this.createErrorResult(
				"Shopify does not support pagination offsets. Use the previous result's meta.endCursor as the cursor.",
				"unsupported_offset",
			);
		}

		// Validate storefrontToken is present (injected by registry via bindings)
		// The shopifyConfig type may not include storefrontToken (removed from schema),
		// but the registry hydrates it from bindings at runtime
		const storefrontToken = (
			this.shopifyConfig as unknown as {
				storefrontToken?: string;
			}
		).storefrontToken;
		if (!storefrontToken) {
			return this.createErrorResult(
				"Shopify storefrontToken not configured. Add SHOPIFY_STOREFRONT_TOKEN binding via Settings > Secrets.",
				"missing_storefront_token",
			);
		}

		const requestedLimit =
			options.limit ?? this.shopifyConfig.limit ?? DEFAULT_PRODUCTS_PER_SEARCH;
		const limit = Number.isNaN(requestedLimit)
			? DEFAULT_PRODUCTS_PER_SEARCH
			: Math.max(
					1,
					Math.min(Math.trunc(requestedLimit), MAX_PRODUCTS_PER_SEARCH),
				);

		try {
			// Build search query with filters
			let searchQuery = query;

			// Add price filters if specified
			if (options.minPrice !== undefined || options.maxPrice !== undefined) {
				// Shopify uses "price:>X" and "price:<X" syntax
				if (options.minPrice !== undefined) {
					searchQuery += ` price:>${options.minPrice}`;
				}
				if (options.maxPrice !== undefined) {
					searchQuery += ` price:<${options.maxPrice}`;
				}
			}

			// Add brand/vendor filter if specified
			if (options.brand) {
				searchQuery += ` vendor:${quoteSearchFilter(options.brand)}`;
			}

			// Add category/product type filter if specified
			if (options.category) {
				searchQuery += ` product_type:${quoteSearchFilter(options.category)}`;
			}

			// Add in-stock filter if specified
			if (options.inStock) {
				searchQuery += ` available_for_sale:true`;
			}

			// Filter by collection if configured
			if (
				this.shopifyConfig.collectionIds &&
				this.shopifyConfig.collectionIds.length > 0
			) {
				// Note: Collection filtering in search query is limited
				// For strict collection filtering, use collection-based queries instead
			}

			// Map sort option
			const { sortKey, reverse } = mapSortToShopify(options.sort);

			// Execute GraphQL query
			const result = await this.executeGraphQL<ShopifySearchResponse>(
				PRODUCT_SEARCH_QUERY,
				{
					query: searchQuery,
					first: limit,
					after: options.cursor ?? null,
					sortKey,
					reverse,
				},
				ctx,
			);

			if (!result.success) {
				return this.createErrorResult(
					result.error ?? "Shopify API request failed",
					result.errorCode,
					Date.now() - startTime,
				);
			}

			// Check for GraphQL errors
			if (result.data.errors && result.data.errors.length > 0) {
				const errorMessage = result.data.errors
					.map((e) => e.message)
					.join("; ");
				return this.createErrorResult(
					`Shopify GraphQL error: ${errorMessage}`,
					"graphql_error",
					Date.now() - startTime,
				);
			}

			const products = result.data.data.products;

			// Transform products to LayoutItems
			const items = products.edges.map((edge) =>
				toLayoutItem(
					edge.node,
					this.shopifyConfig.storeDomain,
					this.shopifyConfig.includeVariants,
				),
			);

			return this.createSuccessResult(items, {
				totalResults: items.length, // Shopify doesn't provide total count in search
				hasMore: products.pageInfo.hasNextPage,
				responseTimeMs: Date.now() - startTime,
				meta: {
					endCursor: products.pageInfo.endCursor ?? null,
					query: searchQuery,
					cached: false,
				},
			});
		} catch (error) {
			return this.createErrorResult(
				error instanceof Error ? error.message : "Unknown error",
				"request_failed",
				Date.now() - startTime,
			);
		}
	}

	/**
	 * Get a single product by handle
	 */
	async getById(id: string, ctx: AdapterContext): Promise<LayoutItem | null> {
		try {
			const result = await this.executeGraphQL<ShopifyProductByHandleResponse>(
				PRODUCT_BY_HANDLE_QUERY,
				{ handle: id },
				ctx,
			);

			if (!result.success || !result.data.data.productByHandle) {
				return null;
			}

			return toLayoutItem(
				result.data.data.productByHandle,
				this.shopifyConfig.storeDomain,
				this.shopifyConfig.includeVariants,
			);
		} catch {
			return null;
		}
	}

	/**
	 * Get multiple products by handles
	 *
	 * Processes in chunks of 5 to stay within the Workers 6 simultaneous
	 * connection limit. Excess connections are queued by the runtime, but
	 * chunking avoids latency spikes on large ID lists.
	 */
	async getByIds(ids: string[], ctx: AdapterContext): Promise<LayoutItem[]> {
		const CHUNK_SIZE = 5;
		const results: (LayoutItem | null)[] = [];

		for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
			const chunk = ids.slice(i, i + CHUNK_SIZE);
			const chunkResults = await Promise.all(
				chunk.map((id) => this.getById(id, ctx)),
			);
			results.push(...chunkResults);
		}

		return results.filter((item): item is LayoutItem => item !== null);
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

		try {
			// Quick search to verify API is responding
			const result = await this.executeGraphQL<ShopifySearchResponse>(
				PRODUCT_SEARCH_QUERY,
				{
					query: "*",
					first: 1,
				},
				ctx,
			);

			const errors = result.success ? result.data.errors : undefined;
			const hasGraphQLErrors = errors && errors.length > 0;
			return {
				healthy: result.success && !hasGraphQLErrors,
				latencyMs: Date.now() - startTime,
				error: hasGraphQLErrors
					? errors.map((error) => error.message).join("; ")
					: result.error,
			};
		} catch (error) {
			return {
				healthy: false,
				latencyMs: Date.now() - startTime,
				error: error instanceof Error ? error.message : "Unknown error",
			};
		}
	}

	// =========================================================================
	// PRIVATE METHODS
	// =========================================================================

	/**
	 * Execute a GraphQL query against the Shopify Storefront API
	 */
	private async executeGraphQL<T>(
		query: string,
		variables: Record<string, unknown>,
		ctx: AdapterContext,
	): Promise<{
		success: boolean;
		data: T;
		error?: string;
		errorCode?: string;
	}> {
		const timeout = this.shopifyConfig.timeout ?? DEFAULT_TIMEOUT;
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), timeout);

		// Combine signals if external signal provided
		const signal = ctx.signal
			? this.combineSignals(ctx.signal, controller.signal)
			: controller.signal;

		// Get storefrontToken from runtime-hydrated config
		// NOTE: storefrontToken is injected by the registry via bindings system
		const storefrontToken = (
			this.shopifyConfig as unknown as {
				storefrontToken?: string;
			}
		).storefrontToken as string;

		try {
			const response = await fetch(this.apiEndpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Shopify-Storefront-Access-Token": storefrontToken,
				},
				body: JSON.stringify({
					query,
					variables,
				}),
				signal,
			});

			if (!response.ok) {
				const errorText = await response.text().catch((error: unknown) => {
					if (controller.signal.aborted) throw error;
					return "Unknown error";
				});
				return {
					success: false,
					data: {} as T,
					error: `Shopify API error: ${response.status} - ${errorText.slice(0, MAX_ERROR_BODY_CHARS)}`,
					errorCode: `http_${response.status}`,
				};
			}

			const data = (await response.json()) as T;
			return {
				success: true,
				data,
			};
		} catch (error) {
			if (
				controller.signal.aborted ||
				(error instanceof Error && error.name === "AbortError")
			) {
				return {
					success: false,
					data: {} as T,
					error: `Request timed out after ${timeout}ms`,
					errorCode: "timeout",
				};
			}

			return {
				success: false,
				data: {} as T,
				error: error instanceof Error ? error.message : "Unknown error",
				errorCode: "network_error",
			};
		} finally {
			clearTimeout(timeoutId);
		}
	}

	/**
	 * Combine multiple AbortSignals into one
	 */
	private combineSignals(...signals: AbortSignal[]): AbortSignal {
		const controller = new AbortController();

		for (const signal of signals) {
			if (signal.aborted) {
				controller.abort();
				break;
			}
			signal.addEventListener("abort", () => controller.abort(), {
				once: true,
			});
		}

		return controller.signal;
	}
}
