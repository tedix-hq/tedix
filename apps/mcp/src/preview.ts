/**
 * Headless Widget Preview Handler
 *
 * GET /_preview?tool=<toolId>&args=<json>
 *
 * Executes a real MCP tool, fetches the widget HTML, and injects a
 * non-executable tool data for standalone rendering. Any headless
 * browser can navigate to the URL and screenshot the fully rendered widget.
 * Local development only: the router answers 404 elsewhere because this path
 * skips the MCP access checks.
 *
 * Pattern: the existing tedix-tool-data hydration seam; no fake host or
 * client-side MCP connection is needed.
 *
 * @module @tedix/mcp/preview
 */

import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { parseAdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { createToolHandler } from "./mcp/handler";
import type { ToolExecutionContext } from "./mcp/handler-types";
import type { CachedAppData } from "./mcp/app-context-cache";
import { getAppContext } from "./mcp/server-factory";
import { fetchWidgetHtmlForApp } from "./mcp/server-widget-csp";
import {
	getToolLayoutSpec,
	resolveToolWidgetRoute,
} from "./mcp/utils/render-widget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import type { AppData } from "./resolution-types";

const log = createMcpLogger("mcp.preview");

function textResponse(body: string, status: number): Response {
	return new Response(body, {
		status,
		headers: { "Content-Type": "text/plain" },
	});
}

// =============================================================================
// MAIN HANDLER
// =============================================================================

export async function handlePreviewRequest(
	request: Request,
	url: URL,
	app: AppData,
	env: CloudflareEnv,
): Promise<Response> {
	const toolId = url.searchParams.get("tool");
	if (!toolId) {
		return new Response(
			"Missing required query parameter: tool\n\nUsage: /_preview?tool=<toolId>&args={...}",
			{ status: 400, headers: { "Content-Type": "text/plain" } },
		);
	}

	// Parse args
	const argsParam = url.searchParams.get("args") ?? "{}";
	let parsedArgs: unknown;
	try {
		parsedArgs = JSON.parse(argsParam);
	} catch {
		log.warn("Preview args are not valid JSON", {
			event: "preview.args_invalid_json",
			toolName: toolId,
			appId: app.id,
			outcome: "invalid",
		});
		return textResponse(`Invalid JSON in "args" parameter: ${argsParam}`, 400);
	}
	if (
		typeof parsedArgs !== "object" ||
		parsedArgs === null ||
		Array.isArray(parsedArgs)
	) {
		log.warn("Preview args are not a JSON object", {
			event: "preview.args_not_object",
			toolName: toolId,
			appId: app.id,
			outcome: "invalid",
		});
		return textResponse('The "args" parameter must be a JSON object.', 400);
	}
	const args = parsedArgs as Record<string, unknown>;

	// Get cached app context with tools
	let cachedData: CachedAppData;
	try {
		cachedData = await getAppContext(app.id, app.slug, env);
	} catch (error) {
		log.error("Preview could not load the app context", {
			event: "preview.app_context_failed",
			toolName: toolId,
			appId: app.id,
			error: contentFreeMcpException(error),
			outcome: "unavailable",
		});
		return textResponse("Failed to load app context.", 502);
	}

	// Find tool by toolId
	const tool = cachedData.tools.find((t) => t.toolId === toolId);
	if (!tool) {
		const available = cachedData.tools
			.filter((t) => t.widgetKey)
			.map((t) => t.toolId)
			.join(", ");
		return new Response(
			`Tool not found: "${toolId}"\n\nAvailable widget tools: ${available || "(none)"}`,
			{ status: 404, headers: { "Content-Type": "text/plain" } },
		);
	}

	// Validate tool has a widget
	if (!tool.widgetKey && !tool.outputTemplate) {
		return new Response(
			`Tool "${toolId}" has no widget. Set widgetKey or outputTemplate on the tool config.`,
			{ status: 400, headers: { "Content-Type": "text/plain" } },
		);
	}

	// Execute tool (with adapter routing, same as normal MCP flow)
	const handler = createToolHandler();
	const toolConfig = (tool.config ?? {}) as unknown as ToolConfig;
	const adapterScope = parseAdapterScope(tool.adapterScope);
	const resultStrategy = tool.resultStrategy as
		| "merge"
		| "first_success"
		| "parallel_all"
		| undefined;
	const externalAnnotations =
		toolConfig.transport === "external"
			? resolveToolAnnotations(tool)
			: undefined;
	const ctx: ToolExecutionContext<ToolConfig> = {
		appId: cachedData.app.id,
		app: cachedData.app,
		appCapabilities: cachedData.capabilities,
		env,
		config: toolConfig,
		toolId: tool.toolId,
		readOnlyHint: externalAnnotations?.readOnlyHint,
		idempotentHint: externalAnnotations?.idempotentHint,
		requestId: crypto.randomUUID(),
		adapterScope,
		resultStrategy,
		appMetadata: cachedData.metadata as Record<string, unknown> | null,
	};

	let structuredContent: Record<string, unknown>;
	try {
		const result = await handler.execute(args, ctx);
		if (result.status >= 400) {
			log.warn("Preview tool returned an error status", {
				event: "preview.tool_error_status",
				toolName: toolId,
				appId: app.id,
				status: result.status,
				outcome: "invalid",
			});
			return textResponse(
				`Tool "${toolId}" failed with status ${result.status}.`,
				result.status < 500 ? result.status : 502,
			);
		}
		structuredContent = handler.buildStructuredContent(result, ctx);
	} catch (error) {
		log.error("Preview tool execution threw", {
			event: "preview.tool_execution_failed",
			toolName: toolId,
			appId: app.id,
			error: contentFreeMcpException(error),
			outcome: "unavailable",
		});
		return textResponse("Tool execution failed.", 502);
	}

	// Derive widget route (same logic as tool-registration.ts)
	let widgetRoute = resolveToolWidgetRoute(tool);
	const layoutSpec = getToolLayoutSpec(tool);

	if (!widgetRoute) {
		// Fallback: use widgetRoute from tool or toolId
		widgetRoute = `/${(tool.widgetRoute || tool.toolId).replace(/^\//, "")}`;
	}

	// Build extra headers for render-capable widgets
	const extraHeaders: Record<string, string> = {};
	if (layoutSpec) {
		extraHeaders["X-Tedix-Layout-Spec"] = JSON.stringify(layoutSpec);
	}

	// Fetch widget HTML
	let html: string;
	try {
		html = await fetchWidgetHtmlForApp(
			cachedData,
			widgetRoute,
			tool.description ?? tool.title,
			env,
			{ extraHeaders, signal: request.signal },
		);
	} catch (error) {
		log.error("Preview widget HTML fetch failed", {
			event: "preview.widget_fetch_failed",
			toolName: toolId,
			appId: app.id,
			error: contentFreeMcpException(error),
			outcome: "unavailable",
		});
		return textResponse("Widget HTML fetch failed.", 502);
	}

	// Inject preview runtime
	const previewHtml = injectPreviewData(html, structuredContent);

	return new Response(previewHtml, {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

// =============================================================================
// RUNTIME INJECTION
// =============================================================================

/**
 * Escape characters that could break out of a JSON script block.
 * Prevent XSS while embedding JSON in <script type="application/json">.
 */
function escapeJsonForScript(json: string): string {
	return json
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026");
}

/** Embed the same inert hydration payload used by the OS host. */
export function injectPreviewData(html: string, toolOutput: unknown): string {
	const data = `<script type="application/json" id="tedix-tool-data">${escapeJsonForScript(JSON.stringify(toolOutput))}</script>`;
	const headClose = html.indexOf("</head>");
	return headClose === -1
		? data + html
		: html.slice(0, headClose) + data + html.slice(headClose);
}
