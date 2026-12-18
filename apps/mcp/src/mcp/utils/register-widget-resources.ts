import type { McpServer } from "@modelcontextprotocol/server";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import { MCP_RESULT_CACHE_HINT_META_KEY } from "@tedix/mcp-shared/transport-post";
import { createMcpLogger } from "../../log";
import type { OpenAiWidgetCSP } from "../types";
import {
	buildAppsSdkResourceMeta,
	buildMcpAppResourceMeta,
	WIDGET_MIME_TYPES,
	WIDGET_RESOURCE_CACHE_HINT,
	type WidgetResourceUris,
} from "./widget-resource";

const log = createMcpLogger("mcp.widget.registration");

type WidgetHostType = "apps-sdk" | "mcp-app";

interface ResourceReadEvent {
	resourceUri: string;
	resourceType: WidgetHostType;
	widgetKey: string;
	toolId: string;
}

export interface WidgetResourceOptions {
	server: McpServer;
	tool: AppTool;
	widgetRoute: string;
	appContext: { id: string; defaultWidgetDomain: string };
	buildCsp: (tool: AppTool) => Promise<OpenAiWidgetCSP>;
	fetchHtml: (
		route: string,
		description: string,
		hostType: WidgetHostType,
		signal?: AbortSignal,
	) => Promise<string>;
	onResourceRead?: (event: ResourceReadEvent) => void;
	/** Request-local set for tools that share the same resource URI. */
	registeredResourceUris?: Set<string>;
}

/** Register the fixed resources; generated MCP Apps views use the shared template. */
export function registerWidgetResources(
	{
		server,
		tool,
		widgetRoute,
		appContext,
		buildCsp,
		fetchHtml,
		onResourceRead,
		registeredResourceUris,
	}: WidgetResourceOptions,
	resourceUris: WidgetResourceUris,
): boolean {
	const widgetDescription =
		tool.widgetDescription ?? tool.description ?? `Widget for ${tool.toolId}`;
	const widgetDomain = appContext.defaultWidgetDomain;

	function register(hostType: WidgetHostType, uri: string): boolean {
		if (registeredResourceUris?.has(uri)) return true;

		const isAppsSdk = hostType === "apps-sdk";
		const resource = server.registerResource(
			isAppsSdk ? `widget-${tool.toolId}` : `mcp-app-${tool.toolId}`,
			uri,
			{
				description: isAppsSdk
					? widgetDescription
					: `${widgetDescription} (mcp-app)`,
			},
			async (_uri, ctx) => {
				onResourceRead?.({
					resourceUri: uri,
					resourceType: hostType,
					widgetKey: tool.widgetKey || tool.toolId,
					toolId: tool.toolId,
				});

				const [html, csp] = await Promise.all([
					fetchHtml(
						widgetRoute,
						widgetDescription,
						hostType,
						ctx?.mcpReq?.signal,
					),
					buildCsp(tool),
				]);

				return {
					contents: [
						{
							uri,
							mimeType: isAppsSdk
								? WIDGET_MIME_TYPES.APPS_SDK
								: WIDGET_MIME_TYPES.MCP_APP,
							text: html,
							_meta: isAppsSdk
								? buildAppsSdkResourceMeta(tool, csp, widgetDomain)
								: buildMcpAppResourceMeta(tool, csp, widgetDomain),
						},
					],
					_meta: {
						[MCP_RESULT_CACHE_HINT_META_KEY]: WIDGET_RESOURCE_CACHE_HINT,
					},
				};
			},
		);

		if (!resource) {
			log.error(
				isAppsSdk
					? "Failed to register Apps SDK resource"
					: "Failed to register MCP App resource",
				{
					event: isAppsSdk
						? "widget_registration.apps_sdk_resource_failed"
						: "widget_registration.mcp_app_resource_failed",
					appId: appContext.id,
					toolName: tool.toolId,
					outcome: "unavailable",
				},
			);
			return false;
		}

		registeredResourceUris?.add(uri);
		return true;
	}

	// Fixed registrations for /r/ views bypass caller filtering and duplicate
	// the shared template's list.
	return (
		register("apps-sdk", resourceUris.appsSdk) &&
		(widgetRoute.startsWith("/r/") || register("mcp-app", resourceUris.mcpApp))
	);
}
