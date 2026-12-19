import { webMcpBridgeScript } from "@tedix/webmcp-core/bridge-script";
import type { WebMcpOrgInfo } from "./webmcp-tool-packs";

export const WEBMCP_BRIDGE_PATH = "/_tedix/webmcp/bridge.js";
export const WEBMCP_MCP_PATH = "/_tedix/webmcp/mcp";

export function webMcpBridgeScriptResponse(head = false): Response {
	return new Response(head ? null : webMcpBridgeScript(), {
		status: 200,
		headers: {
			"content-type": "application/javascript; charset=utf-8",
			"cache-control": "public, max-age=3600",
			"x-content-type-options": "nosniff",
		},
	});
}

export function ensureWebMcpBridge(html: string, org: WebMcpOrgInfo): string {
	if (
		org.webMcpToolPacks.length === 0 ||
		html.includes("data-tedix-webmcp") ||
		html.includes(WEBMCP_BRIDGE_PATH)
	) {
		return html;
	}
	const prefix = org.publicPathPrefix ?? "";
	const mcpUrl = `${prefix}${WEBMCP_MCP_PATH}`;
	const scriptSrc = `${prefix}${WEBMCP_BRIDGE_PATH}?mcp-url=${encodeURIComponent(mcpUrl)}`;
	return html.replace(
		/<\/head>/i,
		`\n\t\t<script type="module" src="${scriptSrc}" data-packs="mcp-server-client" data-mcp-url="${mcpUrl}" data-tedix-webmcp></script>\n$&`,
	);
}

/** Request paths, possibly under a public path prefix, that only WebMCP serves. */
export function isWebMcpRequestPath(pathname: string): boolean {
	return (
		pathname.endsWith(WEBMCP_MCP_PATH) || pathname.endsWith(WEBMCP_BRIDGE_PATH)
	);
}
