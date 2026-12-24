import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { parseAdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import {
	defaultTreeAdapter,
	type DefaultTreeAdapterTypes,
	parse,
} from "parse5";
import type {
	CatalogMcpResource,
	CatalogMcpResourceTemplate,
	ServerContext,
} from "../server-context";
import {
	buildCallerTelemetryFields,
	emitMcpAuditEvent,
	type McpEvent,
	mergeMcpMetadata,
	trackMcpEvent,
} from "../utils/analytics";
import {
	getToolLayoutSpec,
	resolveToolWidgetRoute,
} from "../utils/render-widget";
import { resolveWidgetAppSlug } from "../utils/widget-app";

export function trackResourceRead(
	agent: ServerContext,
	metadata: NonNullable<McpEvent["metadata"]>,
): void {
	const callerFields = buildCallerTelemetryFields(
		agent.callerIdentity,
		agent.personalAgentSession,
	);
	const event: McpEvent = {
		timestamp: new Date().toISOString(),
		eventType: "resource_read",
		appId: agent.appId,
		appSlug: agent.appSlug,
		organizationId: agent.app?.organizationId,
		...callerFields,
		traceId: agent.traceId,
		success: true,
		metadata: mergeMcpMetadata(callerFields.metadata, metadata),
	};
	trackMcpEvent(agent.env, event);
	emitMcpAuditEvent(agent.env, event, agent.ctx.waitUntil.bind(agent.ctx));
}

export type ResourceReadContent =
	| {
			uri: string;
			text: string;
			mimeType?: string;
			_meta?: Record<string, unknown>;
	  }
	| {
			uri: string;
			blob: string;
			mimeType?: string;
			_meta?: Record<string, unknown>;
	  };
export type ResourceReadResult = {
	contents: ResourceReadContent[];
	_meta?: Record<string, unknown>;
};

export function jsonContent(uri: URL, value: unknown, pretty = false) {
	return {
		contents: [
			{
				uri: uri.toString(),
				mimeType: "application/json",
				text: JSON.stringify(value, null, pretty ? 2 : undefined),
			},
		],
	};
}

export function resourceVariable(value: string | string[] | undefined): string {
	return Array.isArray(value) ? value.join("/") : String(value ?? "");
}

export function normalizeGeneratedWidgetRoute(
	widgetPath: string,
): string | null {
	const cleanPath = widgetPath.replace(/^\/+/, "");
	if (!cleanPath.startsWith("r/") || !cleanPath.endsWith(".html")) {
		return null;
	}
	return `/${cleanPath.slice(0, -".html".length)}`;
}

/**
 * Older Gadget manifests can retain the route originally recorded on a tool,
 * while the current canonical route is derived from its `layoutId`. Resource
 * reads must recognize that stored route too: a valid, existing Gadget should
 * never degrade to the generic loading layout merely because its tool was
 * later normalized around `layoutId`.
 */
export function normalizeConfiguredWidgetRoute(
	widgetRoute: string | null | undefined,
): string | null {
	if (typeof widgetRoute !== "string") return null;
	const cleanRoute = widgetRoute.trim().replace(/^\/+/, "");
	if (!cleanRoute.startsWith("r/") || cleanRoute.length === "r/".length) {
		return null;
	}
	return `/${cleanRoute.replace(/\.html$/i, "")}`;
}

export function resolveGeneratedWidgetTool(
	agent: ServerContext,
	appSlug: string,
	route: string,
): ReturnType<ServerContext["loadedTools"]["get"]> {
	const matchingTools = Array.from(agent.loadedTools.values())
		.filter(
			(tool) =>
				resolveWidgetAppSlug(agent, tool) === appSlug &&
				(resolveToolWidgetRoute(tool) === route ||
					normalizeConfiguredWidgetRoute(tool.widgetRoute) === route),
		)
		.sort(
			(a, b) =>
				(a.sortOrder ?? Number.MAX_SAFE_INTEGER) -
					(b.sortOrder ?? Number.MAX_SAFE_INTEGER) ||
				a.toolId.localeCompare(b.toolId),
		);

	return (
		matchingTools.find((tool) => getToolLayoutSpec(tool)) ?? matchingTools[0]
	);
}

export function resourceNotFound(
	uri: URL,
	data?: Record<string, unknown>,
): never {
	throw new ProtocolError(
		ProtocolErrorCode.InvalidParams,
		"Resource not found",
		{
			reason: "resource_not_found",
			uri: uri.toString(),
			resourceUri: uri.toString(),
			...data,
		},
	);
}

function widgetErrorText(element: DefaultTreeAdapterTypes.Element): string {
	const pending = [...element.childNodes].reverse();
	const text: string[] = [];
	for (let node = pending.pop(); node; node = pending.pop()) {
		if (defaultTreeAdapter.isTextNode(node)) {
			text.push(node.value);
		} else if (
			defaultTreeAdapter.isElementNode(node) &&
			node.tagName !== "script" &&
			node.tagName !== "style"
		) {
			for (let i = node.childNodes.length - 1; i >= 0; i--) {
				pending.push(node.childNodes[i]!);
			}
		}
	}
	return text.join("").trim();
}

export function generatedWidgetUnavailableReason(html: string): string | null {
	// Skip parsing ordinary widgets, which don't contain this error heading.
	if (!/widget unavailable/i.test(html)) return null;
	const pending = parse(html).childNodes.reverse();
	let unavailable = false;
	let reason = "";
	for (let node = pending.pop(); node; node = pending.pop()) {
		if (!defaultTreeAdapter.isElementNode(node)) continue;
		if (node.tagName === "h1") {
			unavailable ||=
				widgetErrorText(node).toLowerCase() === "widget unavailable";
		} else if (node.tagName === "p") {
			reason = widgetErrorText(node) || reason;
		}
		for (let i = node.childNodes.length - 1; i >= 0; i--) {
			pending.push(node.childNodes[i]!);
		}
	}
	return unavailable ? reason || "Widget unavailable" : null;
}

export function isWidgetResourceNotFoundReason(reason: string): boolean {
	return /\b404\b|not found/i.test(reason);
}

export async function executeJsonResourceTool(
	agent: ServerContext,
	toolId: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
) {
	const tool = agent.loadedTools.get(toolId);
	if (!tool) return { tool: null, result: null };

	const { executeTool } = await import("../tool-execution");
	const result = await executeTool(agent, tool, args, {
		signal,
		adapterScope: parseAdapterScope(tool.adapterScope),
		resultStrategy: (tool.resultStrategy as ResultStrategy) ?? "merge",
	});
	const text =
		result.content[0]?.text ?? JSON.stringify(result.structuredContent);
	return { tool, result: text };
}

export const MAX_RESOURCE_ID_LENGTH = 120;

export function safeResourceId(prefix: string, value: string): string {
	const id = `${prefix}-${value}`.replace(/[^a-zA-Z0-9_-]+/g, "-");
	// Trim edge hyphens with index scans: `/-+$/` is quadratic on long hyphen
	// runs, and catalog resource URIs come from remote MCP servers.
	let start = 0;
	let end = id.length;
	while (start < end && id[start] === "-") start++;
	while (end > start && id[end - 1] === "-") end--;
	return id.slice(start, end).slice(0, MAX_RESOURCE_ID_LENGTH);
}

/** Catalog storage is intentionally lossless; only expose spec-valid audience
 * values on the MCP wire. The original observation remains in the catalog. */
export function protocolSafeResourceAnnotations(
	annotations:
		| CatalogMcpResource["annotations"]
		| CatalogMcpResourceTemplate["annotations"],
):
	| {
			audience?: Array<"user" | "assistant">;
			priority?: number;
			lastModified?: string;
	  }
	| undefined {
	if (!annotations) return undefined;
	const audience = annotations.audience?.filter(
		(value): value is "user" | "assistant" =>
			value === "user" || value === "assistant",
	);
	const normalized = {
		...(audience?.length ? { audience } : {}),
		...(typeof annotations.priority === "number"
			? { priority: annotations.priority }
			: {}),
		...(typeof annotations.lastModified === "string"
			? { lastModified: annotations.lastModified }
			: {}),
	};
	return Object.keys(normalized).length > 0 ? normalized : undefined;
}
