import { getByPath } from "@tedix/api-contract/utils/object-path";
import type { AppAdapter, McpAdapterConfig } from "@tedix/db/schema/adapters";
import { isMcpConfig } from "@tedix/db/schema/adapters";
import {
	type AdapterContext,
	type AdapterResult,
	BaseAdapter,
	type SearchOptions,
} from "./base";
import { mapMcpSearchResult, normalizeMcpAdapterResult } from "./mcp-result";
import { callAdapterTool } from "./mcp-tool-call";

export class McpAdapter extends BaseAdapter {
	readonly name = "mcp";
	readonly description = "External MCP server integration";
	readonly supportedMarkets: string[] = ["*"];

	private readonly mcpConfig: McpAdapterConfig;
	private readonly fieldMappings: Record<string, string>;

	constructor(adapterConfig: AppAdapter) {
		super(adapterConfig);

		if (!isMcpConfig(adapterConfig.config)) {
			throw new Error("Invalid MCP adapter configuration");
		}

		this.mcpConfig = adapterConfig.config;
		this.fieldMappings =
			(adapterConfig.fieldMappings as Record<string, string>) ?? {};
	}

	async search(
		query: string,
		options: SearchOptions,
		ctx: AdapterContext,
	): Promise<AdapterResult> {
		const startTime = Date.now();

		if (!query || query.trim().length === 0) {
			return this.createErrorResult(
				"Search query is required",
				"missing_query",
			);
		}

		const config = this.mcpConfig;
		const searchTool = config.toolMap?.search;
		if (!searchTool) {
			return this.createErrorResult(
				"MCP search tool not configured",
				"missing_tool",
			);
		}

		try {
			let categoryRefData: unknown;
			const categoryRefTool = config.toolMap.categoryRef;
			if (categoryRefTool && (config.categoryRefRequired || options.category)) {
				const categoryRefArgs = this.buildCategoryRefArgs(query, options);
				const categoryRefResult = await callAdapterTool(
					config,
					categoryRefTool,
					categoryRefArgs,
					ctx,
				);
				categoryRefData = normalizeMcpAdapterResult(
					categoryRefResult,
					config.itemsPath,
				);
			}

			const searchArgs = this.buildSearchArgs(query, options, categoryRefData);
			const searchResult = await callAdapterTool(
				config,
				searchTool,
				searchArgs,
				ctx,
			);
			const { items, totalResults } = mapMcpSearchResult(
				searchResult,
				config,
				this.fieldMappings,
			);

			return this.createSuccessResult(items, {
				totalResults,
				hasMore: items.length < totalResults,
				responseTimeMs: Date.now() - startTime,
				meta: { query, market: options.country, cached: false },
			});
		} catch (error) {
			return this.createErrorResult(
				error instanceof Error ? error.message : "MCP search failed",
				"mcp_error",
				Date.now() - startTime,
			);
		}
	}

	private buildCategoryRefArgs(
		query: string,
		options: SearchOptions,
	): Record<string, unknown> {
		const categoryInput = this.mcpConfig.categoryRefInput ?? {};
		const categoryKey = categoryInput.categoryKey ?? "category";
		const categoryHintKey = categoryInput.categoryHintKey ?? "categoryHint";
		const userTextKey = categoryInput.userTextKey ?? "userText";

		const args: Record<string, unknown> = {};
		const categoryValue = options.category ?? query;

		if (categoryKey) args[categoryKey] = categoryValue;
		if (categoryHintKey) args[categoryHintKey] = categoryValue;

		if (this.mcpConfig.includeUserText ?? true) {
			args[userTextKey] = query;
		}

		if (this.mcpConfig.categoryRefArgs) {
			for (const [key, value] of Object.entries(
				this.mcpConfig.categoryRefArgs,
			)) {
				if (args[key] === undefined) {
					args[key] = value;
				}
			}
		}

		return args;
	}

	private buildSearchArgs(
		query: string,
		options: SearchOptions,
		categoryRefData: unknown,
	): Record<string, unknown> {
		const searchInput = this.mcpConfig.searchInput ?? {};
		const queryKey = searchInput.queryKey ?? "query";
		const queriesKey = searchInput.queriesKey ?? "queries";
		const userTextKey = searchInput.userTextKey ?? "userText";
		const useQueries = searchInput.useQueries ?? false;

		const args: Record<string, unknown> = {
			limit: options.limit,
			country: options.country,
			minPrice: options.minPrice,
			maxPrice: options.maxPrice,
			sort: options.sort,
		};

		if (useQueries) {
			const queries = options.queries?.length ? options.queries : [query];
			args[queriesKey] = queries;
		} else {
			args[queryKey] = query;
		}

		if (this.mcpConfig.includeUserText ?? true) {
			args[userTextKey] = query;
		}

		if (this.mcpConfig.allowGeneric === true) {
			args.allowGeneric = true;
		}

		if (categoryRefData) {
			const categoryRefIdPath =
				this.mcpConfig.categoryRefIdPath ?? "categoryRefId";
			const categoryPath = this.mcpConfig.categoryPath ?? "category";
			const attributesPath = this.mcpConfig.attributesPath ?? "attributes";

			const categoryRefId = getByPath(categoryRefData, categoryRefIdPath);
			const category = getByPath(categoryRefData, categoryPath);
			const attributes = getByPath(categoryRefData, attributesPath);

			if (categoryRefId !== undefined) args.categoryRefId = categoryRefId;
			if (category !== undefined) args.category = category;
			if (attributes !== undefined) args.attributes = attributes;
		}

		if (this.mcpConfig.searchArgs) {
			Object.assign(args, this.mcpConfig.searchArgs);
		}

		// Remove undefined keys to avoid confusing remote MCP servers
		for (const key of Object.keys(args)) {
			if (args[key] === undefined) {
				delete args[key];
			}
		}

		return args;
	}
}
