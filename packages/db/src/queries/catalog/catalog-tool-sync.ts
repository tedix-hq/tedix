import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type {
	ToolExecutionTaskSupport,
	ToolIcon,
	ToolSchemaDialect,
	ToolSchemaSource,
} from "@tedix/api-contract/schemas/tools";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { anyIds, booleanValue, jsonRead } from "../../core-store/dialect";
import type {
	CatalogToolSource,
	ConnectorType,
	HealthStatus,
} from "../../schema/catalog";
import type { CatalogMcpTool } from "../../schema/catalog-mcp";
import { batchNonEmpty } from "../../utils/batch";
import { catalogTables } from "./catalog-tables";
import {
	catalogMcpToolSourceHash,
	catalogMcpToolSourceRef,
	jsonEqual,
} from "./mcp-tool-source";
import type { DbClient as Database } from "../../client";
import { isTedixCatalogToolSource } from "./tool-source-policy";
import {
	normalizeMcpInputSchema,
	normalizeMcpOutputSchema,
	normalizeToolMeta,
	splitToolAnnotations,
	type ToolMetadataSnapshot,
	withUpstreamAnnotationsMeta,
} from "./tool-metadata";
import type { ToolDriftReportItem } from "./drift-reports";

interface CatalogMcpToolSyncInput {
	name: string;
	title?: string;
	description?: string;
	inputSchema?: unknown;
	outputSchema?: unknown;
	icons?: ToolIcon[];
	annotations?: ToolAnnotations;
	execution?: {
		taskSupport?: ToolExecutionTaskSupport;
	};
	_meta?: Record<string, unknown>;
	schemaDialect?: ToolSchemaDialect | null;
	schemaSource?: ToolSchemaSource | null;
	schemaSourceRef?: string | null;
	schemaSourceHash?: string | null;
	schemaSyncedAt?: string | null;
}

/**
 * Get MCP tools for a catalog app
 */
export async function getCatalogMcpTools(
	db: Database,
	catalogAppId: string,
	options: { includeRemoved?: boolean; toolNames?: string[] } = {},
): Promise<CatalogMcpTool[]> {
	const { includeRemoved = false } = options;
	const { appCatalogMcpTools } = catalogTables(db);

	const conditions = [eq(appCatalogMcpTools.catalogAppId, catalogAppId)];

	if (!includeRemoved) {
		conditions.push(isNull(appCatalogMcpTools.removedAt));
	}
	if (options.toolNames) {
		conditions.push(anyIds(db, appCatalogMcpTools.toolName, options.toolNames));
	}

	return db
		.select()
		.from(appCatalogMcpTools)
		.where(and(...conditions))
		.orderBy(appCatalogMcpTools.toolName);
}

/**
 * Sync MCP tools for a catalog app (from health check results)
 * - Upserts tools that exist
 * - Marks tools as removed if not in current set
 */
export async function syncCatalogMcpTools(
	db: Database,
	catalogAppId: string,
	tools: CatalogMcpToolSyncInput[],
	options: { mode?: "full" | "partial" } = {},
): Promise<{
	added: number;
	updated: number;
	removed: number;
	drifts: ToolDriftReportItem[];
}> {
	const now = new Date().toISOString();
	const mode = options.mode ?? "full";
	let added = 0;
	let updated = 0;
	let removed = 0;
	const drifts: ToolDriftReportItem[] = [];
	const writes: BatchItem<"sqlite">[] = [];
	const { appCatalog, appCatalogMcpTools } = catalogTables(db);

	// Get existing tools
	const existingTools = await getCatalogMcpTools(db, catalogAppId, {
		includeRemoved: false,
	});
	const existingToolNames = new Set(existingTools.map((t) => t.toolName));
	const existingToolsByName = new Map(
		existingTools.map((t) => [t.toolName, t]),
	);
	const incomingToolNames = new Set(tools.map((t) => t.name));

	// Upsert incoming tools
	for (const tool of tools) {
		const isNew = !existingToolNames.has(tool.name);
		const existingTool = existingToolsByName.get(tool.name);
		const inputSchema =
			mode === "partial" && existingTool
				? existingTool.inputSchema
				: normalizeMcpInputSchema(tool.inputSchema);
		const outputSchema =
			mode === "partial" && existingTool
				? existingTool.outputSchema
				: normalizeMcpOutputSchema(tool.outputSchema);
		const title =
			tool.title ?? (mode === "partial" ? existingTool?.title : null) ?? null;
		const description =
			tool.description ??
			(mode === "partial" ? existingTool?.description : null) ??
			null;
		const icons =
			mode === "partial" ? (existingTool?.icons ?? null) : (tool.icons ?? null);
		const executionTaskSupport =
			mode === "partial"
				? (existingTool?.executionTaskSupport ?? null)
				: (tool.execution?.taskSupport ?? null);
		// Upstream servers send non-standard annotation keys; keep only the
		// MCP ToolAnnotations shape and park the rest in _meta.
		const upstreamAnnotations = splitToolAnnotations(tool.annotations);
		const annotations =
			mode === "partial"
				? (existingTool?.annotations ?? null)
				: upstreamAnnotations.annotations;
		const meta =
			mode === "partial"
				? (existingTool?.meta ?? null)
				: withUpstreamAnnotationsMeta(
						normalizeToolMeta(tool._meta),
						upstreamAnnotations.extras,
					);
		const schemaDialect =
			tool.schemaDialect ??
			(mode === "partial" ? existingTool?.schemaDialect : null) ??
			"json-schema-2020-12";
		const schemaSource =
			tool.schemaSource ??
			(mode === "partial" ? existingTool?.schemaSource : null) ??
			"mcp";
		const schemaSourceRef =
			tool.schemaSourceRef ??
			(mode === "partial" ? existingTool?.schemaSourceRef : null) ??
			catalogMcpToolSourceRef(catalogAppId, tool.name);
		const schemaSourceHash =
			tool.schemaSourceHash ??
			(mode === "partial" ? existingTool?.schemaSourceHash : null) ??
			(await catalogMcpToolSourceHash({
				toolName: tool.name,
				title,
				description,
				inputSchema,
				outputSchema,
				icons,
				executionTaskSupport,
				annotations,
				meta,
			}));
		const schemaSyncedAt =
			tool.schemaSyncedAt ??
			(mode === "partial" ? existingTool?.schemaSyncedAt : null) ??
			now;
		const upstreamMetadata: ToolMetadataSnapshot = {
			title,
			icons,
			executionTaskSupport,
			annotations,
			meta,
		};
		const provenanceChanged = existingTool
			? existingTool.schemaDialect !== schemaDialect ||
				existingTool.schemaSource !== schemaSource ||
				existingTool.schemaSourceRef !== schemaSourceRef ||
				existingTool.schemaSourceHash !== schemaSourceHash
			: false;
		const changed = existingTool
			? !jsonEqual(existingTool.inputSchema, inputSchema) ||
				!jsonEqual(existingTool.outputSchema, outputSchema) ||
				existingTool.description !== description ||
				existingTool.title !== title ||
				!jsonEqual(existingTool.icons, icons) ||
				existingTool.executionTaskSupport !== executionTaskSupport ||
				!jsonEqual(existingTool.annotations, annotations) ||
				!jsonEqual(existingTool.meta, meta) ||
				provenanceChanged
			: false;

		if (isNew) {
			drifts.push({
				toolName: tool.name,
				driftType: "new_upstream",
				upstreamSchema: inputSchema,
				upstreamOutputSchema: outputSchema,
				upstreamDescription: description ?? undefined,
				upstreamMetadata,
			});
		} else if (changed && existingTool) {
			if (
				!jsonEqual(existingTool.inputSchema, inputSchema) ||
				!jsonEqual(existingTool.outputSchema, outputSchema)
			) {
				drifts.push({
					toolName: tool.name,
					driftType: "schema_changed",
					catalogToolId: existingTool.id,
					currentSchema: existingTool.inputSchema as Record<string, JsonValue>,
					upstreamSchema: inputSchema,
					currentOutputSchema: existingTool.outputSchema as Record<
						string,
						JsonValue
					> | null,
					upstreamOutputSchema: outputSchema,
				});
			}
			if (existingTool.description !== description) {
				drifts.push({
					toolName: tool.name,
					driftType: "description_changed",
					catalogToolId: existingTool.id,
					currentDescription: existingTool.description ?? undefined,
					upstreamDescription: description ?? undefined,
				});
			}
			const currentMetadata: ToolMetadataSnapshot = {
				title: existingTool.title ?? null,
				icons: existingTool.icons ?? null,
				executionTaskSupport: existingTool.executionTaskSupport ?? null,
				annotations: existingTool.annotations ?? null,
				meta: existingTool.meta ?? null,
			};
			if (!jsonEqual(currentMetadata, upstreamMetadata) || provenanceChanged) {
				drifts.push({
					toolName: tool.name,
					driftType: "metadata_changed",
					catalogToolId: existingTool.id,
					currentMetadata,
					upstreamMetadata,
				});
			}
		}

		writes.push(
			db
				.insert(appCatalogMcpTools)
				.values({
					id: crypto.randomUUID(),
					catalogAppId,
					toolName: tool.name,
					title,
					description,
					inputSchema,
					outputSchema,
					icons,
					executionTaskSupport,
					annotations,
					meta,
					schemaDialect,
					schemaSource,
					schemaSourceRef,
					schemaSourceHash,
					schemaSyncedAt,
					detectedAt: now,
					lastSeenAt: now,
					removedAt: null, // Clear removed flag if re-added
				})
				.onConflictDoUpdate({
					target: [
						appCatalogMcpTools.catalogAppId,
						appCatalogMcpTools.toolName,
					],
					set: {
						title,
						description,
						inputSchema,
						outputSchema,
						icons,
						executionTaskSupport,
						annotations,
						meta,
						schemaDialect,
						schemaSource,
						schemaSourceRef,
						schemaSourceHash,
						schemaSyncedAt,
						lastSeenAt: now,
						removedAt: null, // Clear removed flag
					},
				}),
		);

		if (isNew) {
			added++;
		} else if (changed) {
			updated++;
		}
	}

	if (mode === "full") {
		// Mark tools as removed if not in incoming set. Partial store hints are not
		// authoritative enough to remove scanner-provided MCP snapshots.
		for (const existingTool of existingTools) {
			if (!incomingToolNames.has(existingTool.toolName)) {
				drifts.push({
					toolName: existingTool.toolName,
					driftType: "removed_upstream",
					catalogToolId: existingTool.id,
					currentDescription: existingTool.description ?? undefined,
					currentSchema: existingTool.inputSchema as Record<string, JsonValue>,
					currentOutputSchema: existingTool.outputSchema as Record<
						string,
						JsonValue
					> | null,
					currentMetadata: {
						title: existingTool.title ?? null,
						icons: existingTool.icons ?? null,
						executionTaskSupport: existingTool.executionTaskSupport ?? null,
						annotations: existingTool.annotations ?? null,
						meta: existingTool.meta ?? null,
					},
				});
				writes.push(
					db
						.update(appCatalogMcpTools)
						.set({ removedAt: now })
						.where(eq(appCatalogMcpTools.id, existingTool.id)),
				);
				removed++;
			}
		}
	}

	// A large official MCP surface can expose dozens or hundreds of tools. Each
	// sequential D1 write consumes an invocation subrequest, so the old loop
	// failed partway through DataForSEO's inventory. D1 batch is the supported
	// transaction primitive and collapses the entire reconciliation to one
	// database round trip.
	if (writes.length > 0) {
		await db.batch(batchNonEmpty(writes));
	}

	// Derive labels from the active snapshot, including rows retained by a
	// partial sync. Missing readOnlyHint means potentially mutating in MCP.
	const [inventory] = await db
		.select({
			toolCount: count(),
			writeCount: sql<number>`coalesce(sum(case when ${jsonRead(db, appCatalogMcpTools.annotations, ["readOnlyHint"], "boolean")} = ${booleanValue(db, true)} then 0 else 1 end), 0)`,
		})
		.from(appCatalogMcpTools)
		.where(
			and(
				eq(appCatalogMcpTools.catalogAppId, catalogAppId),
				isNull(appCatalogMcpTools.removedAt),
			),
		);
	await db
		.update(appCatalog)
		.set({
			mcpToolCount: inventory?.toolCount ?? 0,
			hasWrites: (inventory?.writeCount ?? 0) > 0,
		})
		.where(eq(appCatalog.id, catalogAppId));

	return { added, updated, removed, drifts };
}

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
