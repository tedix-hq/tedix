import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { jsonWrite } from "../../core-store/dialect";
import { batchNonEmpty } from "../../utils/batch";
import { catalogTables } from "./catalog-tables";
import { getCatalogAppById } from "./get-app";
import { getCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { projectCatalogToolsFromBaseApp } from "@tedix/db/queries/catalog/catalog-surface-sync";
import {
	catalogMcpToolSourceHash,
	catalogMcpToolSourceRef,
	jsonEqual,
} from "./mcp-tool-source";
import type { DbClient as Database } from "../../client";
import {
	mcpToolOutputSchema,
	normalizeExecutionTaskSupport,
	normalizeMcpInputSchema,
	normalizeToolAnnotations,
	normalizeToolIcons,
	normalizeToolMeta,
	normalizeToolTitle,
	type ToolMetadataSnapshot,
} from "./tool-metadata";
import { shouldProjectCatalogToolsFromBaseApp } from "./tool-source-policy";
import type { ToolDriftReportItem } from "./drift-reports";

type UpstreamTool = {
	name: string;
	title?: unknown;
	description?: string;
	inputSchema?: unknown;
	outputSchema?: unknown;
	icons?: unknown;
	execution?: unknown;
	annotations?: unknown;
	_meta?: unknown;
};

export type ListCatalogUpstreamTools = (
	url: string,
) => Promise<
	| { kind: "listed"; tools: UpstreamTool[] }
	| { kind: "requires_auth" }
	| { kind: "http_error"; status: number }
	| { kind: "mcp_error" }
>;

/**
 * Compare the caller's complete upstream tool list with the catalog snapshot.
 * Skip snapshot updates on failure and record when the upstream requires auth.
 */
export async function checkUpstreamDrift(
	db: Database,
	catalogAppId: string,
	listUpstreamTools: ListCatalogUpstreamTools,
): Promise<{
	addedTools: number;
	removedTools: number;
	changedTools: number;
	drifts: ToolDriftReportItem[];
}> {
	const empty = { addedTools: 0, removedTools: 0, changedTools: 0, drifts: [] };
	const { appCatalog, appCatalogMcpTools, upstreamDriftReports } =
		catalogTables(db);

	// 1. Fetch the catalog app
	const catalogApp = await getCatalogAppById(db, catalogAppId);
	if (!catalogApp) {
		console.warn(`[checkUpstreamDrift] Catalog app not found: ${catalogAppId}`);
		return empty;
	}

	if (shouldProjectCatalogToolsFromBaseApp(catalogApp)) {
		const projection = await projectCatalogToolsFromBaseApp(db, catalogAppId);
		console.log(`[checkUpstreamDrift] ${projection.summary}`);
		return empty;
	}

	const upstreamUrl = catalogApp.mcpEndpointNormalized || catalogApp.baseUrl;
	if (!upstreamUrl) {
		console.warn(
			`[checkUpstreamDrift] No MCP endpoint for catalog app: ${catalogAppId}`,
		);
		return empty;
	}

	let result: Awaited<ReturnType<ListCatalogUpstreamTools>>;
	try {
		result = await listUpstreamTools(upstreamUrl);
	} catch (err) {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: connection failed:`,
			err,
		);
		return empty;
	}

	if (result.kind === "requires_auth") {
		await db
			.update(appCatalog)
			.set({
				healthStatus: "requires_auth",
				mcpMetadata: jsonWrite(
					db,
					appCatalog.mcpMetadata,
					["lastScannedAt"],
					new Date().toISOString(),
				),
			})
			.where(eq(appCatalog.id, catalogAppId));
		console.log(
			`[checkUpstreamDrift] ${catalogApp.name}: requires auth, skipping`,
		);
		return empty;
	}

	if (result.kind === "http_error") {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: upstream returned ${result.status}, skipping`,
		);
		return empty;
	}

	if (result.kind === "mcp_error") {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: MCP error response, skipping`,
		);
		return empty;
	}

	const liveTools = result.tools;
	const snapshot = await getCatalogMcpTools(db, catalogAppId, {
		includeRemoved: true,
	});
	if (
		liveTools.length === 0 &&
		snapshot.some((tool) => tool.removedAt === null)
	) {
		console.warn(
			`[checkUpstreamDrift] ${catalogApp.name}: upstream listed no tools despite an active snapshot, skipping`,
		);
		return empty;
	}

	const snapshotByName = new Map(snapshot.map((t) => [t.toolName, t]));
	const liveToolsByName = new Map(liveTools.map((t) => [t.name, t]));
	const now = new Date().toISOString();

	const drifts: ToolDriftReportItem[] = [];
	const writes: BatchItem<"sqlite">[] = [];
	let addedTools = 0;
	let removedTools = 0;
	let changedTools = 0;

	// 4a. Compare live tools against snapshot
	for (const liveTool of liveTools) {
		const snap = snapshotByName.get(liveTool.name);
		const inputSchema = normalizeMcpInputSchema(liveTool.inputSchema);
		const annotations = normalizeToolAnnotations(liveTool.annotations);
		const outputSchema = mcpToolOutputSchema(
			liveTool.outputSchema,
			annotations,
		);
		const title = normalizeToolTitle(liveTool.title);
		const icons = normalizeToolIcons(liveTool.icons);
		const executionTaskSupport = normalizeExecutionTaskSupport(
			liveTool.execution,
		);
		const meta = normalizeToolMeta(liveTool._meta);
		const upstreamMetadata: ToolMetadataSnapshot = {
			title,
			icons,
			executionTaskSupport,
			annotations,
			meta,
		};
		const schemaDialect = "json-schema-2020-12" as const;
		const schemaSource = "mcp" as const;
		const schemaSourceRef = catalogMcpToolSourceRef(
			catalogAppId,
			liveTool.name,
		);
		const schemaSourceHash = await catalogMcpToolSourceHash({
			toolName: liveTool.name,
			title,
			description: liveTool.description ?? null,
			inputSchema,
			outputSchema,
			icons,
			executionTaskSupport,
			annotations,
			meta,
		});

		if (!snap) {
			// new_upstream: tool exists live but not in snapshot
			drifts.push({
				toolName: liveTool.name,
				driftType: "new_upstream",
				upstreamSchema: inputSchema,
				upstreamOutputSchema: outputSchema,
				upstreamDescription: liveTool.description,
				upstreamMetadata,
			});
			addedTools++;

			// Upsert new row into snapshot
			writes.push(
				db
					.insert(appCatalogMcpTools)
					.values({
						id: crypto.randomUUID(),
						catalogAppId,
						toolName: liveTool.name,
						title,
						description: liveTool.description ?? null,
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
						schemaSyncedAt: now,
						detectedAt: now,
						lastSeenAt: now,
					})
					.onConflictDoUpdate({
						target: [
							appCatalogMcpTools.catalogAppId,
							appCatalogMcpTools.toolName,
						],
						set: {
							title,
							description: liveTool.description ?? null,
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
							schemaSyncedAt: now,
							lastSeenAt: now,
							removedAt: null,
						},
					}),
			);
			continue;
		}

		// Tool exists in snapshot — check for drift
		let toolChanged = false;

		if (snap.removedAt) {
			// Was marked removed, now back — treat as new_upstream
			drifts.push({
				toolName: liveTool.name,
				driftType: "new_upstream",
				catalogToolId: snap.id,
				upstreamSchema: inputSchema,
				upstreamOutputSchema: outputSchema,
				upstreamDescription: liveTool.description,
				upstreamMetadata,
			});
			addedTools++;
			toolChanged = true;
		} else {
			// Check schema drift
			if (
				!jsonEqual(inputSchema, snap.inputSchema) ||
				!jsonEqual(outputSchema, snap.outputSchema)
			) {
				drifts.push({
					toolName: liveTool.name,
					driftType: "schema_changed",
					catalogToolId: snap.id,
					currentSchema: (snap.inputSchema ?? undefined) as
						| Record<string, JsonValue>
						| undefined,
					upstreamSchema: inputSchema,
					currentOutputSchema: (snap.outputSchema ?? null) as Record<
						string,
						JsonValue
					> | null,
					upstreamOutputSchema: outputSchema,
				});
				changedTools++;
				toolChanged = true;
			}

			// Check description drift
			if (
				liveTool.description !== undefined &&
				liveTool.description !== snap.description
			) {
				drifts.push({
					toolName: liveTool.name,
					driftType: "description_changed",
					catalogToolId: snap.id,
					currentDescription: snap.description ?? undefined,
					upstreamDescription: liveTool.description,
				});
				if (!toolChanged) changedTools++;
				toolChanged = true;
			}

			const currentMetadata: ToolMetadataSnapshot = {
				title: snap.title ?? null,
				icons: snap.icons ?? null,
				executionTaskSupport: snap.executionTaskSupport ?? null,
				annotations: snap.annotations ?? null,
				meta: snap.meta ?? null,
			};
			if (!jsonEqual(upstreamMetadata, currentMetadata)) {
				drifts.push({
					toolName: liveTool.name,
					driftType: "metadata_changed",
					catalogToolId: snap.id,
					currentMetadata,
					upstreamMetadata,
				});
				if (!toolChanged) changedTools++;
				toolChanged = true;
			}
		}

		// Update snapshot row
		writes.push(
			db
				.insert(appCatalogMcpTools)
				.values({
					id: snap.id,
					catalogAppId,
					toolName: liveTool.name,
					title,
					description: liveTool.description ?? snap.description ?? null,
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
					schemaSyncedAt: now,
					detectedAt: snap.detectedAt,
					lastSeenAt: now,
				})
				.onConflictDoUpdate({
					target: [
						appCatalogMcpTools.catalogAppId,
						appCatalogMcpTools.toolName,
					],
					set: {
						title,
						description: liveTool.description ?? snap.description ?? null,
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
						schemaSyncedAt: now,
						lastSeenAt: now,
						removedAt: null,
					},
				}),
		);
	}

	// 4b. Find tools in snapshot not in live response (removed_upstream)
	for (const snap of snapshot) {
		if (snap.removedAt) continue; // already marked removed
		if (!liveToolsByName.has(snap.toolName)) {
			drifts.push({
				toolName: snap.toolName,
				driftType: "removed_upstream",
				catalogToolId: snap.id,
				currentDescription: snap.description ?? undefined,
				currentSchema: (snap.inputSchema ?? undefined) as
					| Record<string, JsonValue>
					| undefined,
				currentOutputSchema: (snap.outputSchema ?? null) as Record<
					string,
					JsonValue
				> | null,
				currentMetadata: {
					title: snap.title ?? null,
					icons: snap.icons ?? null,
					executionTaskSupport: snap.executionTaskSupport ?? null,
					annotations: snap.annotations ?? null,
					meta: snap.meta ?? null,
				},
			});
			removedTools++;

			// Mark as removed in snapshot
			writes.push(
				db
					.update(appCatalogMcpTools)
					.set({ removedAt: now })
					.where(eq(appCatalogMcpTools.id, snap.id)),
			);
		}
	}

	// Update catalog app lastScannedAt
	writes.push(
		db
			.update(appCatalog)
			.set({
				mcpMetadata: jsonWrite(
					db,
					appCatalog.mcpMetadata,
					["lastScannedAt"],
					now,
				),
			})
			.where(eq(appCatalog.id, catalogAppId)),
	);

	if (drifts.length === 0) {
		writes.push(
			db
				.update(upstreamDriftReports)
				.set({ resolvedAt: now })
				.where(
					and(
						eq(upstreamDriftReports.catalogAppId, catalogAppId),
						isNull(upstreamDriftReports.resolvedAt),
					),
				),
		);
	}

	if (writes.length > 0) {
		await db.batch(batchNonEmpty(writes));
	}

	return { addedTools, removedTools, changedTools, drifts };
}
