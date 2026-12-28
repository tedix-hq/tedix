/**
 * Adapter Registry
 *
 * Central registry for managing data source adapters in the unified
 * multi-tenant MCP engine. Loads adapter configurations from D1 database
 * and creates appropriate adapter instances.
 *
 * Features:
 * - Dynamic adapter loading from D1
 * - Priority-based adapter selection
 * - Parallel search across all adapters
 * - Fallback chain support
 * - Result aggregation and deduplication
 *
 * @module @tedix/api/adapters/registry
 */

import type { DbClient } from "@tedix/db/client";
import { getEnabledAdapters } from "@tedix/db/queries/adapters";
import type { AppAdapter } from "@tedix/db/schema/adapters";

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type {
	AdapterContext,
	AdapterResult,
	BaseAdapter,
	SearchOptions,
} from "./base";
import { CustomAdapter } from "./custom";
import { InternalAdapter } from "./internal";
import { KlarnaAdapter } from "./klarna";
import { McpAdapter } from "./mcp";
import {
	aggregateResults,
	compareAdapterPriority,
	createTimeoutContext,
	filterAdapters,
	type AggregatedResult,
	type RegistrySearchOptions,
} from "./registry-search";
import { hydrateAdapterSecrets } from "./registry-secret-hydration";
import { ShopifyAdapter } from "./shopify";

// =============================================================================
// ADAPTER FACTORY
// =============================================================================

/**
 * Create an adapter instance from configuration
 * Returns null for unsupported adapter types
 */
function createAdapter(config: AppAdapter): BaseAdapter | null {
	switch (config.adapterType) {
		case "klarna":
			return new KlarnaAdapter(config);
		case "shopify":
			return new ShopifyAdapter(config);
		case "custom":
			return new CustomAdapter(config);
		case "mcp":
			return new McpAdapter(config);
		case "internal":
			return new InternalAdapter(config);
		default:
			console.warn(`Unsupported adapter type: ${config.adapterType}`);
			return null;
	}
}

// =============================================================================
// ADAPTER REGISTRY
// =============================================================================

/**
 * Adapter Registry
 *
 * Manages data source adapters for an app. Loads configurations from D1
 * and provides methods for searching across adapters.
 *
 * @example
 * ```typescript
 * const registry = new AdapterRegistry(db, env);
 * await registry.loadAdaptersForApp("app-123");
 *
 * const result = await registry.searchAll("wireless headphones", {
 *   limit: 20,
 *   country: "DE",
 * }, ctx);
 * ```
 */
export class AdapterRegistry {
	private readonly db: DbClient;
	private readonly env: Partial<
		Pick<CloudflareEnv, "SECRETS_MASTER_KEY" | "ENVIRONMENT">
	>;
	private adapters: Map<string, BaseAdapter> = new Map();
	private appId: string | null = null;
	private loadedAt: Date | null = null;

	constructor(
		db: DbClient,
		env: Partial<Pick<CloudflareEnv, "SECRETS_MASTER_KEY" | "ENVIRONMENT">>,
	) {
		this.db = db;
		this.env = env;
	}

	// =========================================================================
	// ADAPTER LOADING
	// =========================================================================

	/**
	 * Load adapters for a specific app from D1
	 * Clears any previously loaded adapters
	 *
	 * @param appId - App ID to load adapters for
	 */
	async loadAdaptersForApp(appId: string): Promise<void> {
		// Clear existing adapters
		this.adapters.clear();
		this.appId = appId;

		// Load enabled adapters from D1 (already sorted by priority)
		const adapterConfigs = await getEnabledAdapters(this.db, appId);

		// Hydrate adapter configs with decrypted secrets
		const hydratedConfigs = await hydrateAdapterSecrets(
			this.db,
			this.env,
			adapterConfigs,
			appId,
		);

		// Create adapter instances with hydrated configs
		for (const config of hydratedConfigs) {
			const adapter = createAdapter(config);
			if (adapter) {
				this.adapters.set(config.id, adapter);
			}
		}

		this.loadedAt = new Date();
	}

	/**
	 * Reload adapters from D1 (useful if config changed)
	 */
	async reload(): Promise<void> {
		if (this.appId) {
			await this.loadAdaptersForApp(this.appId);
		}
	}

	/**
	 * Check if adapters are loaded
	 */
	get isLoaded(): boolean {
		return this.appId !== null && this.adapters.size > 0;
	}

	/**
	 * Get count of loaded adapters
	 */
	get adapterCount(): number {
		return this.adapters.size;
	}

	/**
	 * Get list of loaded adapter names
	 */
	get adapterNames(): string[] {
		return Array.from(this.adapters.values()).map((a) => a.name);
	}

	// =========================================================================
	// SEARCH METHODS
	// =========================================================================

	/**
	 * Search across all loaded adapters in parallel
	 * Results are merged and deduplicated
	 *
	 * @param query - Search query string
	 * @param options - Search options
	 * @param ctx - Adapter context with env bindings
	 * @returns Aggregated results from all adapters
	 */
	async searchAll(
		query: string,
		options: RegistrySearchOptions,
		ctx: AdapterContext,
	): Promise<AggregatedResult> {
		const startTime = Date.now();

		if (!this.isLoaded) {
			return {
				success: false,
				items: [],
				totalResults: 0,
				adapterResults: [],
				errors: [{ adapter: "registry", error: "No adapters loaded" }],
				responseTimeMs: Date.now() - startTime,
			};
		}

		// Filter adapters based on options
		const adaptersToSearch = filterAdapters(this.adapters.values(), options);

		if (adaptersToSearch.length === 0) {
			return {
				success: false,
				items: [],
				totalResults: 0,
				adapterResults: [],
				errors: [{ adapter: "registry", error: "No matching adapters" }],
				responseTimeMs: Date.now() - startTime,
			};
		}

		const timeoutContext = options.timeout
			? createTimeoutContext(ctx, options.timeout)
			: undefined;
		const searchCtx = timeoutContext?.context ?? ctx;

		try {
			const searchPromises = adaptersToSearch.map(async (adapter) => {
				try {
					return await adapter.search(query, options, searchCtx);
				} catch (error) {
					return {
						success: false,
						items: [],
						source: adapter.name,
						error: error instanceof Error ? error.message : "Unknown error",
					} as AdapterResult;
				}
			});

			const results = await Promise.all(searchPromises);
			return aggregateResults(results, startTime);
		} finally {
			timeoutContext?.dispose();
		}
	}

	/**
	 * Search using only the primary (highest priority) adapter
	 *
	 * @param query - Search query string
	 * @param options - Search options
	 * @param ctx - Adapter context
	 * @returns Result from primary adapter
	 */
	async searchPrimary(
		query: string,
		options: SearchOptions,
		ctx: AdapterContext,
	): Promise<AdapterResult> {
		const startTime = Date.now();

		const primary = this.getPrimaryAdapter();
		if (!primary) {
			return {
				success: false,
				items: [],
				source: "registry",
				error: "No primary adapter available",
				responseTimeMs: Date.now() - startTime,
			};
		}

		try {
			return await primary.search(query, options, ctx);
		} catch (error) {
			return {
				success: false,
				items: [],
				source: primary.name,
				error: error instanceof Error ? error.message : "Unknown error",
				responseTimeMs: Date.now() - startTime,
			};
		}
	}

	/**
	 * Search with fallback chain
	 * Tries each adapter in priority order until one succeeds
	 *
	 * @param query - Search query string
	 * @param options - Search options
	 * @param ctx - Adapter context
	 * @returns First successful result, or last error
	 */
	async searchWithFallback(
		query: string,
		options: SearchOptions,
		ctx: AdapterContext,
	): Promise<AdapterResult> {
		const startTime = Date.now();

		const adapters = this.getAdaptersSortedByPriority();
		if (adapters.length === 0) {
			return {
				success: false,
				items: [],
				source: "registry",
				error: "No adapters available",
				responseTimeMs: Date.now() - startTime,
			};
		}

		let lastError: AdapterResult | null = null;

		for (const adapter of adapters) {
			try {
				const result = await adapter.search(query, options, ctx);

				if (result.success && result.items.length > 0) {
					// Success! Add total time to result
					return {
						...result,
						responseTimeMs: Date.now() - startTime,
					};
				}

				// No items found, try next adapter
				lastError = result;
			} catch (error) {
				lastError = {
					success: false,
					items: [],
					source: adapter.name,
					error: error instanceof Error ? error.message : "Unknown error",
					responseTimeMs: Date.now() - startTime,
				};
			}
		}

		// All adapters failed
		return (
			lastError ?? {
				success: false,
				items: [],
				source: "registry",
				error: "All adapters failed",
				responseTimeMs: Date.now() - startTime,
			}
		);
	}

	// =========================================================================
	// ADAPTER ACCESS
	// =========================================================================

	/**
	 * Get the primary (highest priority) adapter
	 */
	getPrimaryAdapter(): BaseAdapter | null {
		const adapters = this.getAdaptersSortedByPriority();
		return adapters[0] ?? null;
	}

	/**
	 * Get an adapter by ID
	 */
	getAdapterById(id: string): BaseAdapter | null {
		return this.adapters.get(id) ?? null;
	}

	/**
	 * Get all adapters sorted by priority (descending)
	 */
	getAdaptersSortedByPriority(): BaseAdapter[] {
		return Array.from(this.adapters.values()).sort(compareAdapterPriority);
	}

	/**
	 * Get adapters by type
	 */
	getAdaptersByType(type: string): BaseAdapter[] {
		return Array.from(this.adapters.values()).filter(
			(adapter) => adapter.adapterType === type,
		);
	}

	// =========================================================================
	// HEALTH CHECKS
	// =========================================================================

	/**
	 * Check health of all loaded adapters
	 *
	 * @param ctx - Adapter context
	 * @returns Health status for each adapter
	 */
	async checkHealth(ctx: AdapterContext): Promise<
		Array<{
			adapter: string;
			healthy: boolean;
			latencyMs?: number;
			error?: string;
		}>
	> {
		return Promise.all(
			Array.from(this.adapters.values()).map(async (adapter) => {
				try {
					const health = await adapter.healthCheck(ctx);
					return { adapter: adapter.name, ...health };
				} catch (error) {
					console.error({
						component: "api.adapter-registry",
						event: "adapter_health_check_failed",
						adapter: adapter.name,
						exception: safeExceptionTopology(error),
					});
					return {
						adapter: adapter.name,
						healthy: false,
						error: "Health check failed",
					};
				}
			}),
		);
	}
}
