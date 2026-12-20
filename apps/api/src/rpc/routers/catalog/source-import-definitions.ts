import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { CreateFromEndpointInput } from "@tedix/api-contract/schemas/catalog-ingestion";
import { MCP_EVENTS_EXTENSION } from "@tedix/api-contract/schemas/mcp-events";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { getCatalogAppById } from "@tedix/db/queries/catalog/get-app";
import { syncCatalogAppFromStore } from "@tedix/db/queries/catalog/upsert-sync";
import { readMcpToolSignInRequired } from "../../../lib/mcp-tool-sign-in";
import type { BaseContext } from "../../context";

export async function importCatalogDefinitions(
	input: CreateFromEndpointInput,
	context: BaseContext,
) {
	const { db } = context;
	const name = input.name?.trim();
	if (!name || !input.definitions) {
		throw baseErrorConstructors.BAD_REQUEST({
			message: "Supply an upstream URL or a listing name and definitions",
		});
	}
	const { id, tools, events } = input.definitions;
	const result = await syncCatalogAppFromStore(
		db,
		{
			source: "official",
			sourceAppId: id,
			name,
			description: input.description,
			category: input.category,
			developer: input.developer,
			website: input.website,
			logoUrl: input.logoUrl,
			connectorType: "MCP",
			distributionChannel: "INDIVIDUAL",
			developerType: "THIRD_PARTY",
			status: "ENABLED",
			reviewStatus: "RELEASED",
			authTypes: [input.authType],
			rawData: { definitionImport: true },
			mcpMetadata: {
				capabilities: {
					...(tools.length ? { tools: {} } : {}),
					...(events.length
						? { extensions: { [MCP_EVENTS_EXTENSION]: { events } } }
						: {}),
				},
			},
		},
		{ definitionImport: true, assetBaseUrl: context.env.ASSETS_URL },
	);
	if (!result) {
		throw baseErrorConstructors.CONFLICT({
			message: "The definition ID is unavailable for this catalog listing",
		});
	}
	await syncCatalogMcpTools(db, result.app.id, tools);
	// Metadata and tools are written separately, so a concurrent reimport
	// of the same ID can interleave. Publish only if the stored set is
	// exactly what this caller submitted; otherwise reject so the caller
	// retries rather than receiving success for a mixed set.
	const { getCatalogMcpTools } =
		await import("@tedix/db/queries/catalog/catalog-tool-sync");
	const [stored, storedTools] = await Promise.all([
		getCatalogAppById(db, result.app.id),
		getCatalogMcpTools(db, result.app.id, { includeRemoved: false }),
	]);
	const storedExtension = stored?.mcpMetadata?.capabilities?.extensions?.[
		MCP_EVENTS_EXTENSION
	] as { events?: unknown } | undefined;
	const storedEvents = storedExtension?.events ?? [];
	const sameTools =
		storedTools.length === tools.length &&
		storedTools.every((row) => tools.some((t) => t.name === row.toolName));
	if (
		!sameTools ||
		// JSONB reorders object keys, so compare structurally; round-trip the
		// submitted events so dropped `undefined` members match storage.
		stableStringify(storedEvents) !==
			stableStringify(JSON.parse(JSON.stringify(events)))
	) {
		throw baseErrorConstructors.CONFLICT({
			message:
				"Another import of this definition ID changed the listing; retry",
		});
	}
	return {
		catalogApp: {
			id: result.app.id,
			slug: result.app.slug,
			name,
			mcpEndpointNormalized: null,
		},
		created: result.created,
		toolsDiscovered: tools.length,
		signInRequiredToolsDiscovered: tools.filter(
			(tool) => readMcpToolSignInRequired(tool._meta) === true,
		).length,
		eventsImported: events.length,
		resourcesDiscovered: 0,
		promptsDiscovered: 0,
		transport: null,
		serverName: null,
		serverVersion: null,
		healthStatus: "unknown" as const,
		connectTimeMs: null,
	};
}
