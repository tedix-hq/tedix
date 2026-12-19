import type { CatalogApp, CatalogToolSource } from "../../schema/catalog";

export class CatalogProxyAppToolMutationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CatalogProxyAppToolMutationError";
	}
}

export function isTedixCatalogToolSource(
	toolSource: CatalogToolSource | null | undefined,
): boolean {
	return (
		toolSource === "tedix_app" ||
		toolSource === "openapi" ||
		toolSource === "google-discovery"
	);
}

export function isTedixHostedMcpEndpoint(endpoint: string | null | undefined) {
	if (!endpoint) return false;
	try {
		const hostname = new URL(endpoint).hostname.toLowerCase();
		return (
			hostname.endsWith(".mcp.tedix.dev") ||
			hostname.endsWith(".mcp.tedix.tech")
		);
	} catch {
		return false;
	}
}

export function shouldProjectCatalogToolsFromBaseApp(
	catalogApp: Pick<
		CatalogApp,
		"toolSource" | "mcpEndpointNormalized" | "baseUrl"
	>,
): boolean {
	return (
		isTedixCatalogToolSource(catalogApp.toolSource) ||
		isTedixHostedMcpEndpoint(
			catalogApp.mcpEndpointNormalized ?? catalogApp.baseUrl,
		)
	);
}
