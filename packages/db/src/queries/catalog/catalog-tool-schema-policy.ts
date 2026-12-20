import type { ToolSchemaSource } from "@tedix/api-contract/schemas/tools";
import type {
	CatalogToolSource,
	ConnectorType,
	HealthStatus,
} from "../../schema/catalog";
import { isTedixCatalogToolSource } from "./tool-source-policy";

export function fallbackCatalogSchemaSource(
	toolSource: CatalogToolSource,
): ToolSchemaSource {
	if (toolSource === "openapi" || toolSource === "google-discovery") {
		return toolSource;
	}
	return "mcp";
}

function isKnownUnavailableUpstreamSnapshot(
	toolSource: CatalogToolSource,
	healthStatus: HealthStatus | null,
): boolean {
	return (
		toolSource === "upstream_mcp" &&
		(healthStatus === "requires_auth" ||
			healthStatus === "blocked" ||
			healthStatus === "unsupported" ||
			healthStatus === "unhealthy")
	);
}

type CatalogToolSourcePolicy = {
	requiresBaseApp: boolean;
	requiresMcpEndpoint: boolean;
	emptySnapshotIsIntegrityIssue: boolean;
	generatedSnapshotRequiresMetadata: boolean;
};

export function catalogToolSourcePolicy(app: {
	toolSource: CatalogToolSource;
	healthStatus: HealthStatus | null;
	connectorType: ConnectorType;
	mcpToolCount: number | null;
}): CatalogToolSourcePolicy {
	const generated = isTedixCatalogToolSource(app.toolSource);
	const listingOnly =
		app.connectorType === "FIRST_PARTY_ECOSYSTEM" ||
		(app.connectorType !== "MCP" && (app.mcpToolCount ?? 0) === 0);
	return {
		requiresBaseApp: generated && !listingOnly,
		requiresMcpEndpoint: app.toolSource === "upstream_mcp" && !listingOnly,
		emptySnapshotIsIntegrityIssue:
			!listingOnly &&
			(generated ||
				!isKnownUnavailableUpstreamSnapshot(app.toolSource, app.healthStatus)),
		generatedSnapshotRequiresMetadata: generated && !listingOnly,
	};
}
