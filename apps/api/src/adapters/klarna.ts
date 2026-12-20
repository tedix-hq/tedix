/**
 * Klarna Adapter
 *
 * Connects to Klarna's official shopping MCP server via Streamable HTTP.
 * Single-phase search: one MCP tool call returns products with full offer data,
 * historical price drops, trending badges, and installment info.
 *
 * @module @tedix/api/adapters/klarna
 */

import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import type {
	AppAdapter,
	KlarnaAdapterConfig,
} from "@tedix/db/schema/adapters";
import { isKlarnaConfig } from "@tedix/db/schema/adapters";
import { omitUndefined } from "../lib/json";
import { callMcpTool } from "../lib/mcp-client";
import {
	type AdapterContext,
	type AdapterResult,
	BaseAdapter,
	type SearchOptions,
} from "./base";
import { type KlarnaMcpProduct, toLayoutItem } from "./klarna-mapping";

const KLARNA_MCP_ENDPOINT = "https://mcp-product-search.klarna.com/mcp";
const DEFAULT_TIMEOUT = 30000;
// search_products returns at most 10 results per page.
const MAX_PRODUCTS_PER_SEARCH = 10;

export class KlarnaAdapter extends BaseAdapter {
	readonly name = "klarna";
	readonly description = "Klarna shopping price comparison via MCP";
	readonly supportedMarkets = [
		"DE",
		"SE",
		"DK",
		"NO",
		"FI",
		"UK",
		"FR",
		"AT",
		"US",
		"IE",
		"ES",
		"IT",
		"NL",
	];

	private readonly klarnaConfig: KlarnaAdapterConfig;

	constructor(adapterConfig: AppAdapter) {
		super(adapterConfig);
		if (!isKlarnaConfig(adapterConfig.config)) {
			throw new Error("Invalid Klarna adapter configuration");
		}
		this.klarnaConfig = adapterConfig.config;
	}

	async search(
		query: string,
		options: SearchOptions,
		_ctx: AdapterContext,
	): Promise<AdapterResult> {
		const startTime = Date.now();

		if (!query || query.trim().length === 0) {
			return this.createErrorResult(
				"Search query is required",
				"missing_query",
			);
		}

		const market = this.resolveMarket(options.country);
		const configuredLimit =
			this.klarnaConfig.maxProducts ?? this.klarnaConfig.limit ?? 10;
		const limit = Math.min(
			options.limit ?? configuredLimit,
			MAX_PRODUCTS_PER_SEARCH,
		);

		// Build MCP tool arguments
		const args: Record<string, unknown> = {
			query,
			country: market,
			size: limit,
		};
		if (options.offset) args.offset = options.offset;

		// Build filters
		const filters: Record<string, string | number> = {};
		if (options.minPrice !== undefined || options.maxPrice !== undefined) {
			filters.priceRange = `${options.minPrice ?? ""}_${options.maxPrice ?? ""}`;
		}
		if (options.priceDrop) {
			// Minimum percent off.
			filters.sale = 10;
		}
		if (Object.keys(filters).length > 0) {
			args.filters = filters;
		}

		try {
			const result = await callMcpTool(
				KLARNA_MCP_ENDPOINT,
				"search_products",
				args,
				{ timeout: this.klarnaConfig.timeout ?? DEFAULT_TIMEOUT },
			);

			if (!result.success) {
				return this.createErrorResult(
					result.error ?? "Klarna MCP call failed",
					result.errorCode,
					Date.now() - startTime,
				);
			}

			// Extract products from _meta.allProducts (rich data) or structuredContent (fallback)
			const meta = result.rawResult?._meta as
				| { allProducts?: KlarnaMcpProduct[] }
				| undefined;
			const structured = result.rawResult?.structuredContent as
				| {
						products?: Array<{
							id: string;
							name: string;
							price: string;
							url: string;
						}>;
						hasMore?: boolean;
				  }
				| undefined;

			let items: LayoutItem[];
			let hasMore = false;

			if (meta?.allProducts && meta.allProducts.length > 0) {
				items = meta.allProducts.map((p) => toLayoutItem(p, market));
				hasMore = structured?.hasMore ?? false;
			} else if (structured?.products && structured.products.length > 0) {
				// Fallback: structured products have less data
				items = structured.products.map((p) => ({
					id: p.id,
					title: p.name,
					url: p.url,
					metadata: omitUndefined({ source: "klarna", market }),
				}));
				hasMore = structured.hasMore ?? false;
			} else {
				items = [];
			}

			return this.createSuccessResult(items, {
				totalResults: items.length,
				hasMore,
				responseTimeMs: Date.now() - startTime,
				meta: { query, market, cached: false },
			});
		} catch (error) {
			return this.createErrorResult(
				error instanceof Error ? error.message : "Unknown error",
				"request_failed",
				Date.now() - startTime,
			);
		}
	}

	async healthCheck(_ctx: AdapterContext): Promise<{
		healthy: boolean;
		latencyMs?: number;
		error?: string;
	}> {
		const startTime = Date.now();
		try {
			const result = await callMcpTool(
				KLARNA_MCP_ENDPOINT,
				"search_products",
				{
					query: "test",
					country: this.klarnaConfig.defaultMarket ?? "DE",
					size: 1,
				},
				{ timeout: 5000 },
			);
			return {
				healthy: result.success,
				latencyMs: Date.now() - startTime,
				error: result.success ? undefined : result.error,
			};
		} catch (error) {
			return {
				healthy: false,
				latencyMs: Date.now() - startTime,
				error: error instanceof Error ? error.message : "Unknown error",
			};
		}
	}

	private resolveMarket(country?: string): string {
		if (country && this.supportedMarkets.includes(country.toUpperCase())) {
			return country.toUpperCase();
		}
		return (
			this.klarnaConfig.defaultMarket ?? this.klarnaConfig.markets?.[0] ?? "DE"
		);
	}
}
