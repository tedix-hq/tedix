import type {
	StandardSchemaWithJSON,
	ToolAnnotations,
} from "@modelcontextprotocol/server";
import { clientSupportsTasks } from "@tedix/mcp-shared/tasks";
import { createMcpLogger } from "../../log";
import {
	type ToolCallback,
	wrapToolCallTelemetry,
} from "../middleware/telemetry";
import type { ServerContext } from "../server-context";
import { resolveToolRequestMeta } from "../tool-registration";
import {
	registerWidgetResources,
	type WidgetResourceOptions,
} from "./register-widget-resources";
import {
	deferTaskHandleOutputValidation,
	type ToolInputStandardSchema,
} from "./schema";
import { resolveWidgetAppSlug } from "./widget-app";
import { buildResourceUris, type WidgetResourceUris } from "./widget-resource";
import { buildToolMeta } from "./widget-tool-meta";

const log = createMcpLogger("mcp.widget.registration");

export interface WidgetAppContext {
	id: string;
	slug: string;
	name: string;
	defaultWidgetDomain: string;
}

export interface RegisterWidgetOptions extends WidgetResourceOptions {
	serverCtx: ServerContext;
	appContext: WidgetAppContext;
	annotations?: ToolAnnotations;
	inputSchema: ToolInputStandardSchema;
	outputSchema?: StandardSchemaWithJSON;
	handler: ToolCallback;
	/** Per-tool security schemes for ChatGPT OAuth UI triggering. */
	securitySchemes?: Array<{ type: string; scopes?: string[] }>;
}

export interface RegisterWidgetResult {
	toolName: string;
	resourceUris: WidgetResourceUris;
	outputTemplate: string;
}

/** Register the tool with its widget references, then mount its resources. */
export async function registerWidgetTool(
	options: RegisterWidgetOptions,
): Promise<RegisterWidgetResult | null> {
	const {
		server,
		serverCtx,
		tool,
		widgetRoute,
		appContext,
		annotations,
		inputSchema,
		outputSchema,
		handler,
		securitySchemes,
	} = options;

	try {
		if (!tool.toolId) {
			log.error("Widget tool missing identifier", {
				event: "widget_registration.tool_id_missing",
				appId: appContext.id,
				outcome: "invalid",
			});
			return null;
		}

		if (!widgetRoute) {
			log.error("Widget tool missing route", {
				event: "widget_registration.route_missing",
				appId: appContext.id,
				toolName: tool.toolId,
				outcome: "invalid",
			});
			return null;
		}

		if (!appContext.slug) {
			log.error("Widget app slug missing", {
				event: "widget_registration.app_slug_missing",
				appId: appContext.id,
				toolName: tool.toolId,
				outcome: "invalid",
			});
			return null;
		}

		const resourceUris = buildResourceUris(
			resolveWidgetAppSlug({ appSlug: appContext.slug }, tool),
			widgetRoute,
		);
		const toolMeta: Record<string, unknown> = buildToolMeta(
			tool,
			resourceUris,
			serverCtx.env?.ENVIRONMENT === "development",
		);
		if (securitySchemes) {
			toolMeta.securitySchemes = securitySchemes;
		}
		toolMeta["com.tedix/appSlug"] = appContext.slug;

		const telemetryCb = wrapToolCallTelemetry(
			tool.toolId,
			serverCtx,
			handler,
			tool,
		);
		const outputCb: ToolCallback = async (args, ctx) =>
			deferTaskHandleOutputValidation(
				await telemetryCb(args, ctx),
				clientSupportsTasks(
					resolveToolRequestMeta(ctx.mcpReq?._meta, serverCtx.requestMeta),
				),
			);
		const registeredTool = server.registerTool(
			tool.toolId,
			{
				title: tool.title,
				description: tool.description ?? `Tool: ${tool.toolId}`,
				inputSchema,
				...(outputSchema && { outputSchema }),
				...(tool.icons ? { icons: tool.icons } : {}),
				annotations,
				_meta: toolMeta,
			},
			(outputSchema ? outputCb : telemetryCb) as unknown as Parameters<
				typeof server.registerTool
			>[2],
		);

		if (!registeredTool) {
			log.error("Failed to register widget tool", {
				event: "widget_registration.tool_failed",
				appId: appContext.id,
				toolName: tool.toolId,
				outcome: "unavailable",
			});
			return null;
		}

		if (!registerWidgetResources(options, resourceUris)) {
			try {
				registeredTool.remove();
			} catch {
				// Ignore cleanup errors.
			}
			return null;
		}

		return {
			toolName: tool.toolId,
			resourceUris,
			outputTemplate: resourceUris.appsSdk,
		};
	} catch (error) {
		log.error("Widget registration failed", {
			event: "widget_registration.failed",
			appId: appContext.id,
			toolName: tool.toolId,
			outcome: "unavailable",
			error,
		});
		return null;
	}
}
