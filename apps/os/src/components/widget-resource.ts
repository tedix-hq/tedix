import {
	McpUiResourcePermissionsSchema,
	type McpUiResourceCsp,
	type McpUiResourcePermissions,
} from "@modelcontextprotocol/ext-apps";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readWidgetProxyResponse } from "./widget-proxy-response";

const MCP_APP_PERMISSION_KEYS = new Set([
	"camera",
	"microphone",
	"geolocation",
	"clipboardWrite",
]);

export interface WidgetResource {
	html: string;
	csp?: McpUiResourceCsp;
	permissions?: McpUiResourcePermissions;
}

function parseWidgetPermissions(
	value: unknown,
): McpUiResourcePermissions | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) return undefined;
	for (const [key, request] of Object.entries(value)) {
		if (
			!MCP_APP_PERMISSION_KEYS.has(key) ||
			!isRecord(request) ||
			Object.keys(request).length > 0
		) {
			return undefined;
		}
	}
	const parsed = McpUiResourcePermissionsSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/**
 * Pull the HTML document and MCP Apps CSP out of a `resources/read` result.
 * Security metadata rides on the resource `_meta.ui`, not the tool
 * (docs/engineering/mcp/apps.md, "Resource Contract").
 */
export function extractWidgetResource(payload: unknown): WidgetResource {
	if (!isRecord(payload) || !Array.isArray(payload.contents)) {
		throw new Error("Widget resource response carried no contents.");
	}
	const first: unknown = payload.contents[0];
	if (!isRecord(first)) {
		throw new Error("Widget resource response carried no content item.");
	}
	const mimeType = typeof first.mimeType === "string" ? first.mimeType : "";
	if (!mimeType.startsWith("text/html")) {
		throw new Error(`Widget resource has unsupported MIME type: ${mimeType}`);
	}
	let html: string;
	if (typeof first.text === "string") {
		html = first.text;
	} else if (typeof first.blob === "string") {
		html = atob(first.blob);
	} else {
		throw new Error("Widget resource content is neither text nor blob.");
	}
	const meta = first._meta;
	const ui = isRecord(meta) && isRecord(meta.ui) ? meta.ui : undefined;
	const csp = ui && isRecord(ui.csp) ? (ui.csp as McpUiResourceCsp) : undefined;
	const permissions = parseWidgetPermissions(ui?.permissions);
	return { html, csp, permissions };
}

/** Load a widget's `ui://` resource through the governed same-origin proxy. */
export async function loadWidgetResource(
	appSlug: string,
	resourceUri: string,
	signal: AbortSignal,
): Promise<WidgetResource> {
	const params = new URLSearchParams({ app: appSlug, uri: resourceUri });
	const response = await fetch(`/widgets/resource?${params.toString()}`, {
		credentials: "include",
		signal,
	});
	return extractWidgetResource(await readWidgetProxyResponse(response));
}
