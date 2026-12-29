import { call } from "@orpc/server";
import { McpConfigSchema } from "@tedix/api-contract/schemas/app-mcp-config";
import type { WorkspaceConnectionSetupAction } from "@tedix/api-contract/schemas/workspace-connection-setup";
import { getAppsBySlugsWithTools } from "@tedix/db/queries/app-records";
import { getCatalogAppById } from "@tedix/db/queries/catalog/get-app";
import type { App } from "@tedix/db/schema/apps";
import { requestFirstPartyMcp } from "../lib/first-party-mcp";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { appsContractRouter } from "../rpc/routers/apps";

function appLink(entries: unknown, id: string | null) {
	if (!Array.isArray(entries) || !id) return;
	const entry = entries.find((row) => row?.appId === id);
	return McpConfigSchema.shape.aggregateApps.unwrap().element.safeParse(entry)
		.data;
}

/** Catalog installations are empty proxies. Resolve both links afresh for
 * every read, including calls made after a previous successful discovery. */
export async function workspaceCatalogRead(
	context: BaseContext,
	organizationId: string,
	app: App,
	request: Extract<
		WorkspaceConnectionSetupAction,
		{ action: "tools" | "readTool" }
	>,
	pageSize: number,
) {
	const { sourceAppId, catalogAppId } = app;
	const proxy = app.metadata?.mcpConfig;
	const link = appLink(proxy?.aggregateApps, sourceAppId);
	if (
		!sourceAppId ||
		!catalogAppId ||
		proxy?.connectionProviderId ||
		proxy?.tenantMcpBinding ||
		link?.connectionProviderId
	)
		return null;
	if (!link)
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			"The installed app has lost its catalog link. Ask an admin to check the app in Apps.",
		);
	const membership = await call(
		appsContractRouter.getGatewayMembership,
		{ appId: app.id },
		{ context },
	);
	if (
		!membership.enabled ||
		!membership.gateway ||
		membership.unavailableReason
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			membership.unavailableReason ??
				"This app is switched off for the organization.",
		);
	const gateway = membership.gateway;
	const catalog = await getCatalogAppById(context.db, catalogAppId);
	if (!catalog?.authTypes?.includes("NONE")) return null;
	const [host, source] = await getAppsBySlugsWithTools(context.db, [
		{
			appId: gateway.id,
			slug: gateway.slug,
			hostOrganizationId: organizationId,
			includeTools: false,
		},
		{
			appId: sourceAppId,
			slug: link.slug,
			hostOrganizationId: organizationId,
			toolIds: link.toolIds,
			endpointPrefixes: link.endpointPrefixes,
		},
	]);
	const mount = appLink(host?.app.metadata?.mcpConfig?.aggregateApps, app.id);
	if (
		!mount ||
		mount.connectionProviderId ||
		mount.endpointPrefixes?.length ||
		host?.app.visibility === "disabled"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The organization gateway does not allow public reads for this app. Ask an admin to check its gateway settings.",
		);
	if (
		!source ||
		source.app.catalogAppId !== catalogAppId ||
		source.app.sourceAppId ||
		source.app.visibility === "disabled" ||
		source.app.metadata?.mcpConfig?.connectionProviderId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The catalog source is unavailable to this organization. Ask an admin to check the installation.",
		);
	const tools = source.tools.filter((tool) => {
		const config = tool.config;
		return (
			(!mount.toolIds?.length || mount.toolIds.includes(tool.toolId)) &&
			tool.enabled &&
			tool.visibility === "public" &&
			!tool.authRequired &&
			tool.writeCapability === "read" &&
			tool.annotations?.destructiveHint !== true &&
			tool.annotations?.readOnlyHint !== false &&
			config?.transport === "mcp" &&
			// Catalog merges can change the ID while the installed source
			// still serves the same public endpoint. Never follow a changed URL.
			(catalog.mcpEndpointNormalized
				? catalog.mcpEndpointNormalized.startsWith("https://") &&
					config.mcpServerUrl === catalog.mcpEndpointNormalized
				: config.mcpServerId === catalogAppId) &&
			!config.auth &&
			!config.tenantMcpEndpointRequired
		);
	});
	if (!tools.length)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"This app has no enabled public read-only tools for Chat. Check the tools and access settings in Apps.",
		);
	if (request.action === "tools") {
		const query = request.query?.toLowerCase();
		const matches = tools.filter(
			(row) =>
				!query ||
				[row.toolId, row.title, row.description].some((text) =>
					text?.toLowerCase().includes(query),
				),
		);
		const end = request.offset + pageSize;
		return {
			tools: matches.slice(request.offset, end).map((row) => ({
				tool: row.toolId,
				title: row.title,
				description: row.description,
				inputSchema: row.inputSchema,
				enabled: true,
				readOnly: true,
				destructive: false,
				publicRead: true,
			})),
			total: matches.length,
			hasMore: matches.length > end,
		};
	}
	// App details show the mounted name. Resolve it only against the
	// same eligible rows, preferring an exact source ID.
	const tool =
		tools.find((row) => row.toolId === request.tool) ??
		tools.find(
			(row) => `${link.prefix ?? link.slug}__${row.toolId}` === request.tool,
		);
	if (!tool || !context.user?.sub) return null;
	const { MCP_URL, MCP_SERVICE } = context.env;
	if (!MCP_URL || !MCP_SERVICE)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The app gateway is unavailable.",
		);
	const result = await requestFirstPartyMcp(
		{
			url: `${MCP_URL}/mcp`,
			clientName: "tedix-workspace-chat",
			fetch: (url, init) => MCP_SERVICE.fetch(url, init),
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": organizationId,
				"X-Tedix-Host": `${gateway.slug}.${new URL(MCP_URL).hostname}`,
				"X-Tedix-Acting-User": context.user.sub,
				"X-Tedix-Kernel": "true",
				"X-Tedix-Tedi-Scopes": "connections.read",
			},
		},
		"tools/call",
		{
			name: `${mount.prefix ?? mount.slug}__${tool.toolId}`,
			arguments: request.args,
			_meta: {
				"tedix/publicCatalogRead": {
					rowId: tool.id,
					sourceAppId,
					updatedAt: tool.updatedAt,
				},
			},
		},
	);
	if (
		result.resultType === "input_required" ||
		result.isError ||
		!Array.isArray(result.content)
	)
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			"The gateway did not return a successful public tool result.",
		);
	return {
		app: app.slug,
		tool: tool.toolId,
		content: result.content,
		structuredContent: result.structuredContent,
	};
}
