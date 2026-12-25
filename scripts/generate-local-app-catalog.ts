import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
	CatalogAppDetailSchema,
	ListCatalogAppsOutputSchema,
} from "@tedix/api-contract/schemas/catalog-apps";
import { deriveToolWriteCapability } from "@tedix/api-contract/schemas/tool-policy-metadata";

const publicCatalog = "https://tedix.dev/api/catalog/";
const snapshotOwner = "00000000-0000-4000-8000-000000000020";

// Only prepare base apps for reviewed, direct endpoints. A healthy listing
// alone does not establish that it can run without a managed connection.
const directEndpoints = new Map([
	[
		"barcode-label-lab",
		"https://mcp.nebulacafe.studio/claude/life/barcode-label-lab/mcp",
	],
	["bowling-data", "https://bowlingdata.co/api/agent"],
	[
		"compareac-us-air-conditioner-heat-pump-and-space-h",
		"https://compare.ac/api/mcp?client=claude-connector",
	],
]);
const slugs = [
	...directEndpoints.keys(),
	"classicalbot",
	"archsplace",
	"editkitz",
];

const detailSchema = CatalogAppDetailSchema.pick({
	id: true,
	slug: true,
	name: true,
	description: true,
	connectorType: true,
	distributionChannel: true,
	developer: true,
	website: true,
	category: true,
	authTypes: true,
	hasWrites: true,
	hasInteractive: true,
	mcpEndpointNormalized: true,
	status: true,
	toolSource: true,
	tools: true,
	storeListings: true,
});

async function getPublicCatalog(path: string): Promise<unknown> {
	const response = await fetch(new URL(path, publicCatalog), {
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok)
		throw new Error(`Public catalog ${path}: HTTP ${response.status}`);
	return response.json();
}

type SqlValue = string | number | boolean | null;

function sqlValue(value: SqlValue): string {
	if (value === null) return "NULL";
	if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
	if (typeof value === "number") return String(value);
	if (value.includes("\0")) throw new Error("Unexpected NUL in catalog data");
	return `'${value.replaceAll("'", "''")}'`;
}

function insert(table: string, row: Record<string, SqlValue>) {
	return `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(sqlValue).join(", ")}) ON CONFLICT DO NOTHING;`;
}

function localId(kind: "app" | "tool", publicId: string) {
	const hex = createHash("sha256")
		.update(`local-catalog:${kind}:${publicId}`)
		.digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// This is a maintainer build step. The launcher consumes the checked-in SQL
// with its usual local seed and has no network fallback.
const index = ListCatalogAppsOutputSchema.parse(
	await getPublicCatalog(
		"apps?source=claude&healthStatus=healthy&limit=200&sortBy=name",
	),
);
const statements = [
	"-- Generated from the public App Store by bun scripts/generate-local-app-catalog.ts.",
	insert("organizations", {
		id: snapshotOwner,
		name: "Bundled App Catalog",
		slug: "local-app-catalog",
	}),
];
for (const slug of slugs) {
	const listing = index.apps.find((app) => app.slug === slug);
	if (!listing) throw new Error(`Missing public listing for ${slug}`);
	const app = detailSchema.parse(
		await getPublicCatalog(`app?slug=${encodeURIComponent(slug)}`),
	);
	if (app.id !== listing.id || app.slug !== slug || app.status !== "ENABLED")
		throw new Error(`Public listing and detail disagree for ${slug}`);
	const endpoint = directEndpoints.get(slug);
	const tools = (app.tools ?? []).filter((tool) => !tool.removedAt);
	if (
		endpoint &&
		(app.mcpEndpointNormalized !== endpoint ||
			app.connectorType !== "MCP" ||
			app.toolSource !== "upstream_mcp" ||
			app.authTypes?.join() !== "NONE" ||
			app.hasWrites !== false ||
			tools.length === 0 ||
			tools.some(
				(tool) =>
					tool.signInRequired ||
					deriveToolWriteCapability(tool.annotations) !== "read",
			))
	)
		throw new Error(`Direct local install needs review for ${slug}`);

	statements.push(
		insert("app_catalog", {
			id: app.id,
			slug,
			name: app.name,
			description: app.description,
			developer: app.developer,
			developer_type: listing.developerType,
			website: app.website,
			category: app.category,
			connector_type: listing.connectorType,
			distribution_channel: app.distributionChannel,
			status: app.status,
			review_status: "RELEASED",
			is_discoverable: true,
			has_writes: app.hasWrites ?? false,
			has_interactive: app.hasInteractive ?? false,
			auth_types: JSON.stringify(app.authTypes),
			tool_source: app.toolSource,
			health_status: listing.healthStatus,
			mcp_endpoint_normalized: endpoint ?? null,
			mcp_tool_count: endpoint ? tools.length : 0,
			source_created_at: listing.sourceCreatedAt,
			last_synced_at: listing.lastSyncedAt,
			created_at: listing.createdAt,
			updated_at: listing.updatedAt,
		}),
	);
	for (const store of app.storeListings ?? []) {
		statements.push(
			insert("app_catalog_store_listings", {
				id: store.id,
				catalog_app_id: app.id,
				source: store.source,
				source_app_id: store.sourceAppId,
				regions: JSON.stringify(store.regions),
				review_status: store.reviewStatus,
				auth_required: store.authRequired ?? false,
				last_synced_at: store.lastSyncedAt,
			}),
		);
	}
	if (!endpoint) continue;

	const baseAppId = localId("app", app.id);
	statements.push(
		insert("apps", {
			id: baseAppId,
			catalog_app_id: app.id,
			organization_id: snapshotOwner,
			name: app.name,
			slug: `local-catalog-${slug}`,
			description: app.description,
			visibility: "public",
			metadata: JSON.stringify({
				mcpConfig: { authMode: "authenticated", autoSync: false },
			}),
		}),
	);
	for (const tool of tools) {
		const definition = {
			title: tool.title ?? tool.toolName,
			description: tool.description,
			input_schema: JSON.stringify(tool.inputSchema),
			output_schema: tool.outputSchema
				? JSON.stringify(tool.outputSchema)
				: null,
			annotations: JSON.stringify(tool.annotations),
			schema_source: "mcp",
			schema_dialect: "json-schema-2020-12",
		};
		statements.push(
			insert("app_catalog_mcp_tools", {
				...definition,
				id: tool.id,
				catalog_app_id: app.id,
				tool_name: tool.toolName,
				detected_at: tool.detectedAt,
				last_seen_at: tool.lastSeenAt,
			}),
			insert("app_tools", {
				...definition,
				id: localId("tool", tool.id),
				app_id: baseAppId,
				tool_id: tool.toolName,
				tool_type_id: "mcp",
				write_capability: "read",
				review_state: "pending",
				config: JSON.stringify({
					transport: "mcp",
					mcpServerUrl: endpoint,
					mcpToolName: tool.toolName,
					mcpServerId: app.id,
				}),
			}),
		);
	}
}
await writeFile(
	new URL("./local-app-catalog.generated.sql", import.meta.url),
	`${statements.join("\n")}\n`,
);
