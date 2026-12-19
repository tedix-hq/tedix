import {
	aggregateSurfaceRetainedRows,
	rememberAggregateSurface,
} from "../../src/aggregate-surface-cache";
import { discoveryShardR2Key } from "../../src/aggregate-discovery-shard-storage";
import { internalToolCache } from "../../src/aggregate-internal-tool-cache";
import { hydrateRequestAggregateApps } from "../../src/mcp-request-catalog-aggregate-apps";
import type { CachedAppData } from "../../src/mcp/app-context-cache";
import { buildMcpServer } from "../../src/mcp/server-factory";

const mount = {
	slug: "fixture",
	prefix: "fixture",
	organizationId: "fixture-org",
	organizationMount: true,
};

export default {
	async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext) {
		if (new URL(request.url).pathname === "/seed") {
			await env.AGGREGATE_CACHE.put(
				discoveryShardR2Key(mount, "initial"),
				JSON.stringify({
					tools: Array.from({ length: 20422 }, (_, i) => ({
						id: `compact_${i}`,
						toolId: `fixture__read_item_${i}`,
						title: `Read item ${i}`,
						description: `Fictional compact descriptor ${i} `.padEnd(280, "x"),
						enabled: true,
						inputSchema: { type: "object", properties: {} },
						config: {
							transport: "rpc",
							endpoint: "apps/getBySlugWithTools",
							_discoveryShard: true,
						},
						annotations: { readOnlyHint: true },
						writeCapability: "read",
					})),
					toolScopes: {},
				}),
				{ customMetadata: { builtAt: String(Date.now()) } },
			);
			// Cached source rows are parsed JSON, including flat description strings.
			const tools = Array.from({ length: 5791 }, (_, i) =>
				JSON.parse(
					JSON.stringify({
						toolId: `retained_${i}`,
						inputSchema: {
							type: "object",
							properties: Object.fromEntries(
								Array.from({ length: 80 }, (_, j) => [
									`field_${j}`,
									{
										type: "string",
										description: `Fictional schema ${i}/${j} `.padEnd(90, "x"),
									},
								]),
							),
						},
					}),
				),
			);
			rememberAggregateSurface(
				"memory-fixture",
				{
					tools,
					resources: [],
					resourceTemplates: [],
					prompts: [],
				} as never,
				true,
			);
			return Response.json({ retainedSchemas: aggregateSurfaceRetainedRows() });
		}
		const cached = {
			app: { id: "fixture-app", slug: "connect", name: "Memory fixture" },
			tools: [],
			metadata: { mcpConfig: { codeMode: true } },
			capabilities: {},
			catalogResources: [],
			catalogResourceTemplates: [],
			catalogPrompts: [],
			expiresAt: Date.now() + 60_000,
		} as unknown as CachedAppData;
		const aggregate = await hydrateRequestAggregateApps({
			cachedData: cached,
			resolvedApp: { app: cached.app } as never,
			env,
			ctx,
			multiOrgResource: true,
			multiOrgSelection: {
				organizations: [
					{
						organizationId: mount.organizationId,
						descopeTenantId: "fixture",
						gatewaySlug: mount.slug,
					},
				],
			},
			requestedToolName: "code",
			connectTaskRequest: false,
			taskBody: null,
			readBody: async () => null,
			requestedCodeModeNamespaces: null,
			aggregateNamespaces: null,
			directHomeKernelCall: false,
		});
		if (aggregate instanceof Response) return aggregate;
		const server = await buildMcpServer(
			aggregate.cachedData,
			{
				authType: "service",
				organizationId: "fixture-org",
				scopes: ["mcp:apps.read"],
			},
			env,
			ctx,
			undefined,
			undefined,
			undefined,
			undefined,
			"code",
			undefined,
			undefined,
			undefined,
			false,
			async (tool) => tool,
		);
		await server.close();
		return Response.json({
			compactTools: aggregate.cachedData.tools.length,
			retainedSchemas: aggregateSurfaceRetainedRows(),
			retainedSources: internalToolCache.size,
		});
	},
};
