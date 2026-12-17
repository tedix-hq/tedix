import {
	ProtocolError,
	ProtocolErrorCode,
	ResourceTemplate,
} from "@modelcontextprotocol/server";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-scopes";
import type { AppTool, ServerContext } from "../server-context";
import { evaluateMcpToolScopeAuthorization } from "../codemode-auth";
import {
	getToolLayoutSpec,
	resolveToolWidgetRoute,
	getToolBundleHtml,
} from "../utils/render-widget";
import {
	buildMcpAppResourceMeta,
	buildResourceUris,
} from "../utils/register-widget";
import { isWidgetAppSlug, resolveWidgetAppSlug } from "../utils/widget-app";
import {
	SIDEBAR_APP_ROUTE,
	SIDEBAR_APP_WIDGET_DESCRIPTION,
} from "../sidebar-app";
import {
	GENERATED_MCP_APP_WIDGET_TEMPLATE,
	registerCatalogMcpResources,
} from "./catalog-resource-registration";
import { registerCatalogMcpPrompts } from "./catalog-prompts";
import {
	executeJsonResourceTool,
	generatedWidgetUnavailableReason,
	isWidgetResourceNotFoundReason,
	jsonContent,
	normalizeGeneratedWidgetRoute,
	resolveGeneratedWidgetTool,
	resourceNotFound,
	resourceVariable,
	trackResourceRead,
} from "./resource-template-helpers";

/**
 * Register MCP resource templates for live tedi/app/tool data.
 *
 * Templates use URI patterns with variables resolved at read time:
 * - `tedi://{tediSlug}/status` → calls `get_tedi_status`
 * - `app://{appSlug}/health` → calls `get_app_health`
 * - `tool://{toolId}/schema` → returns D1 tool input/output schema
 */
export function registerResourceTemplates(agent: ServerContext): void {
	registerCatalogMcpResources(agent);
	registerCatalogMcpPrompts(agent);

	agent.server.registerResource(
		"tedi-status",
		new ResourceTemplate("tedi://{tediSlug}/status", { list: undefined }),
		{ description: "Live tedi runtime status. URI: tedi://{tediSlug}/status" },
		async (uri, variables, ctx) => {
			const tediSlug = String(variables.tediSlug ?? "");
			try {
				const { tool, result } = await executeJsonResourceTool(
					agent,
					"get_tedi_status",
					{ slug: tediSlug },
					ctx?.mcpReq?.signal,
				);
				if (!tool) {
					return jsonContent(uri, {
						error: "get_tedi_status tool not available",
						slug: tediSlug,
					});
				}
				return {
					contents: [
						{ uri: uri.toString(), mimeType: "application/json", text: result },
					],
				};
			} catch (error) {
				return jsonContent(uri, {
					error: error instanceof Error ? error.message : String(error),
					slug: tediSlug,
				});
			}
		},
	);

	agent.server.registerResource(
		"app-health",
		new ResourceTemplate("app://{appSlug}/health", { list: undefined }),
		{ description: "App health and status. URI: app://{appSlug}/health" },
		async (uri, variables, ctx) => {
			const appSlug = String(variables.appSlug ?? "");
			try {
				const { tool, result } = await executeJsonResourceTool(
					agent,
					"get_app_health",
					{ slug: appSlug },
					ctx?.mcpReq?.signal,
				);
				if (!tool) {
					const isCurrentApp = appSlug === agent.appSlug;
					return jsonContent(
						uri,
						isCurrentApp
							? {
									slug: agent.appSlug,
									name: agent.app.name,
									toolCount: agent.loadedTools.size,
									status: "running",
								}
							: { error: "get_app_health tool not available", slug: appSlug },
					);
				}
				return {
					contents: [
						{ uri: uri.toString(), mimeType: "application/json", text: result },
					],
				};
			} catch (error) {
				return jsonContent(uri, {
					error: error instanceof Error ? error.message : String(error),
					slug: appSlug,
				});
			}
		},
	);

	agent.server.registerResource(
		"tool-schema",
		new ResourceTemplate("tool://{toolId}/schema", { list: undefined }),
		{
			description:
				"Tool input/output schema from D1. URI: tool://{toolId}/schema",
		},
		async (uri, variables) => {
			const toolId = String(variables.toolId ?? "");
			const tool = agent.loadedTools.get(toolId);
			if (!tool) {
				return jsonContent(uri, {
					error: `Tool not found: ${toolId}`,
					availableTools: Array.from(agent.loadedTools.keys()),
				});
			}

			return jsonContent(
				uri,
				{
					toolId: tool.toolId,
					title: tool.title,
					description: tool.description,
					toolTypeId: tool.toolTypeId,
					inputSchema: tool.inputSchema,
					outputSchema: tool.outputSchema,
					annotations: tool.annotations,
				},
				true,
			);
		},
	);

	agent.server.registerResource(
		"generated-mcp-app-widget",
		new ResourceTemplate(GENERATED_MCP_APP_WIDGET_TEMPLATE, {
			list: async () => {
				const views = new Map<string, AppTool>();
				for (const tool of agent.loadedTools.values()) {
					// Native registration owns the app opt-in and client Apps gates.
					if (!tool.enabled || !agent.appToolIds.has(tool.toolId)) continue;
					const route = resolveToolWidgetRoute(tool);
					const appSlug = resolveWidgetAppSlug(agent, tool);
					if (!route || !isWidgetAppSlug(appSlug)) continue;
					const matchingTool = resolveGeneratedWidgetTool(
						agent,
						appSlug,
						route,
					);
					if (!matchingTool) continue;
					try {
						if (
							!evaluateMcpToolScopeAuthorization(
								agent,
								matchingTool,
								resolveMcpToolNamespace(matchingTool),
							).authorized
						)
							continue;
					} catch (error) {
						// An unclassified tool must not break discovery of other views.
						if (
							error instanceof Error &&
							error.message.startsWith(
								"Missing MCP capability mapping for tool:",
							)
						)
							continue;
						throw error;
					}
					views.set(buildResourceUris(appSlug, route, "").mcpApp, matchingTool);
				}
				if (views.size === 0) return { resources: [] };
				const csp = await agent.buildAppCsp();
				return {
					resources: [...views]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([uri, tool]) => ({
							uri,
							name: tool.toolId,
							title: tool.title,
							mimeType: "text/html;profile=mcp-app",
							_meta: buildMcpAppResourceMeta(
								tool,
								csp,
								agent.getWidgetDomain(),
								{ prefersBorder: false },
							),
						})),
				};
			},
		}),
		{
			description:
				"Generated MCP-App widget shell. URI: ui://widgets/mcp-app/{appSlug}/r/{layoutId}.html",
		},
		async (uri, variables, ctx) => {
			const appSlug = resourceVariable(variables.appSlug);
			const widgetPath = resourceVariable(variables.widgetPath);
			const route = normalizeGeneratedWidgetRoute(widgetPath);
			if (!isWidgetAppSlug(appSlug) || !route) {
				resourceNotFound(uri, {
					resourceType: "mcp-app",
					expectedTemplate: "ui://widgets/mcp-app/{appSlug}/r/{layoutId}.html",
				});
			}

			trackResourceRead(agent, {
				resourceUri: uri.toString(),
				resourceType: "mcp-app",
				sourceAppSlug: appSlug,
				widgetKey: route,
			});
			const matchingTool = resolveGeneratedWidgetTool(agent, appSlug, route);

			// Bundle-tier widget: the tool carries a committed self-contained HTML
			// document. Serve it verbatim under the same CSP envelope instead of
			// the json-render shell; the host injects execution data through the
			// existing tedix-tool-data seam exactly as for generated widgets.
			const bundleHtml = matchingTool ? getToolBundleHtml(matchingTool) : null;
			if (bundleHtml) {
				const bundleCsp = await agent.buildAppCsp();
				return {
					contents: [
						{
							uri: uri.toString(),
							mimeType: "text/html;profile=mcp-app",
							text: bundleHtml,
							_meta: buildMcpAppResourceMeta(
								matchingTool ?? null,
								bundleCsp,
								agent.getWidgetDomain(),
								{ prefersBorder: false },
							),
						},
					],
				};
			}

			const layoutSpec = matchingTool ? getToolLayoutSpec(matchingTool) : null;
			const extraHeaders = layoutSpec
				? { "X-Tedix-Layout-Spec": JSON.stringify(layoutSpec) }
				: undefined;

			const [html, csp] = await Promise.all([
				agent.fetchWidgetHtmlForAppSlug(
					appSlug,
					route,
					"Generated MCP-App widget",
					{ extraHeaders, signal: ctx?.mcpReq?.signal },
				),
				agent.buildAppCsp(),
			]);
			const unavailableReason = generatedWidgetUnavailableReason(html);
			if (!html.trim() || unavailableReason) {
				if (
					!unavailableReason ||
					isWidgetResourceNotFoundReason(unavailableReason)
				) {
					resourceNotFound(uri, {
						resourceType: "mcp-app",
						sourceAppSlug: appSlug,
						widgetRoute: route,
					});
				}
				throw new ProtocolError(
					ProtocolErrorCode.InternalError,
					`Resource ${uri.toString()} unavailable: ${unavailableReason}`,
					{
						reason: "resource_unavailable",
						resourceUri: uri.toString(),
						resourceType: "mcp-app",
						sourceAppSlug: appSlug,
						widgetRoute: route,
					},
				);
			}
			const widgetDomain = agent.getWidgetDomain();

			return {
				contents: [
					{
						uri: uri.toString(),
						mimeType: "text/html;profile=mcp-app",
						text: html,
						_meta: buildMcpAppResourceMeta(
							matchingTool ?? null,
							csp,
							widgetDomain,
							{
								prefersBorder: false,
								// Connect advertises the sidebar under its own slug, which reaches
								// this template rather than the bootstrap resource.
								...(!matchingTool && route === SIDEBAR_APP_ROUTE
									? { description: SIDEBAR_APP_WIDGET_DESCRIPTION }
									: {}),
							},
						),
					},
				],
			};
		},
	);

	console.log(
		"[MCP] Registered 4 resource templates: tedi-status, app-health, tool-schema, generated-mcp-app-widget",
	);
}
