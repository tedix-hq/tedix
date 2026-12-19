import type {
	ToolAnnotations,
	ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { appCatalogMcpTools } from "../../schema/catalog-mcp";
import type {
	appTools as schemaAppTools,
	ToolReviewDiff,
	ToolReviewPendingDefinition,
} from "../../schema/tools";
import {
	type buildCatalogMcpConnectionAuth,
	writeCapabilityRank,
} from "./catalog-mcp-auth";
import type { SyncCatalogToolsToAppResultItem } from "./sync-tools-to-app";
import { jsonEqual } from "./mcp-tool-source";
import type { normalizeToolAnnotations } from "./tool-metadata";

export interface PlannedToolUpdate {
	id: string;
	set: Partial<typeof schemaAppTools.$inferInsert>;
}

interface DiffExistingCatalogToolParams extends Pick<
	ToolReviewPendingDefinition,
	| "inputSchema"
	| "outputSchema"
	| "title"
	| "icons"
	| "executionTaskSupport"
	| "meta"
> {
	ct: typeof appCatalogMcpTools.$inferSelect;
	liveRow: typeof schemaAppTools.$inferSelect | undefined;
	existing: typeof schemaAppTools.$inferSelect;
	annotations: ReturnType<typeof normalizeToolAnnotations>;
	declaredWriteCapability: ToolWriteCapability | null;
	schemaSourceRef: string;
	schemaSourceHash: string;
	mcpServerUrl: string;
	tenantMcpEndpointRequired: boolean;
	catalogAppId: string;
	authConfig: ReturnType<typeof buildCatalogMcpConnectionAuth>;
	approval: ToolReviewDiff["approval"];
	dryRun: boolean;
	now: string;
	reviewBatchId: string;
	plannedUpdates: PlannedToolUpdate[];
	results: SyncCatalogToolsToAppResultItem[];
}

export function diffExistingCatalogTool({
	ct,
	liveRow,
	existing,
	inputSchema,
	outputSchema,
	title,
	icons,
	executionTaskSupport,
	annotations,
	declaredWriteCapability,
	meta,
	schemaSourceRef,
	schemaSourceHash,
	mcpServerUrl,
	tenantMcpEndpointRequired,
	catalogAppId,
	authConfig,
	approval,
	dryRun,
	now,
	reviewBatchId,
	plannedUpdates,
	results,
}: DiffExistingCatalogToolParams) {
	// Existing tool — detect what changed
	const existingConfig =
		(existing.config as Record<string, unknown> | null) ?? {};
	const transportMatch =
		existingConfig.transport === "mcp" &&
		existingConfig.mcpToolName === ct.toolName;
	const urlMatch = existingConfig.mcpServerUrl === mcpServerUrl;
	const schemaChanged = !jsonEqual(existing.inputSchema, inputSchema);
	const effectiveOutputSchema =
		!ct.outputSchema &&
		transportMatch &&
		urlMatch &&
		existing.outputSchema?.["x-tedix-provenance"] === "inferred"
			? existing.outputSchema
			: outputSchema;
	const outputSchemaChanged = !jsonEqual(
		existing.outputSchema,
		effectiveOutputSchema,
	);
	const descChanged = existing.description !== ct.description;
	const titleChanged = existing.title !== title;
	const iconsChanged = !jsonEqual(existing.icons, icons);
	const executionChanged =
		existing.executionTaskSupport !== executionTaskSupport;
	const annotationsChanged = !jsonEqual(existing.annotations, annotations);
	// Separate from annotationsChanged: rows written before the column
	// existed carry correct annotations and a NULL declaration, and would
	// otherwise never be re-synced into a classified state.
	// An upstream server that sends NO annotations derives `null`, which
	// carries no information — it cannot contradict anything. Overwriting a
	// declaration with it destroyed the remediation available to tools whose
	// upstream never sends annotations: an operator declared the capability
	// (by hand on the row, or through writeCapabilityOverrides), and the next
	// routine catalog sync silently erased it, reported as an unremarkable
	// "1 updated". The unclassified report could therefore never shrink for
	// exactly the rows it exists to surface, and at the apps/mcp destructive
	// gate the swing was GATED -> UNGATED, not fail-safe. An existing NULL is
	// kept — the row predates the declaration requirement and stays gated —
	// while an override is a fresh declaration that outranks the stored one.
	//
	// Upstream still wins whenever it actually speaks, so a tool that changes
	// from read-only to destructive re-derives correctly.
	const writeCapability =
		declaredWriteCapability ?? existing?.writeCapability ?? null;
	const writeCapabilityChanged =
		(existing.writeCapability ?? null) !== (writeCapability ?? null);
	const metaChanged = !jsonEqual(existing.meta, meta);
	const metadataChanged =
		titleChanged ||
		iconsChanged ||
		executionChanged ||
		annotationsChanged ||
		writeCapabilityChanged ||
		metaChanged;
	const provenanceChanged =
		existing.schemaDialect !== "json-schema-2020-12" ||
		existing.schemaSource !== "mcp" ||
		existing.schemaSourceRef !== schemaSourceRef ||
		existing.schemaSourceHash !== schemaSourceHash;

	const typeMatch = existing.toolTypeId === "mcp";
	// Preserve custom fields (timeout, paramMap, staticParams, etc.) while
	// refreshing every catalog-owned transport/auth field. The old equality
	// gate checked URL + tool name but ignored auth, so changing a provider
	// from the default connection header to DataForSEO's Basic template left
	// existing rows permanently stale.
	const refreshedConfig = {
		...existingConfig,
		transport: "mcp" as const,
		mcpServerUrl,
		...(tenantMcpEndpointRequired ? { tenantMcpEndpointRequired: true } : {}),
		mcpToolName: ct.toolName,
		mcpServerId: catalogAppId,
		...(authConfig && !tenantMcpEndpointRequired ? { auth: authConfig } : {}),
	};
	// A review covers this exact execution contract. Never carry it forward
	// when a refresh changes behavior, origin, credentials or source identity.
	const reviewInvalidated =
		existingConfig.connectionReadOnly === true &&
		(schemaChanged ||
			outputSchemaChanged ||
			descChanged ||
			executionChanged ||
			annotationsChanged ||
			writeCapabilityChanged ||
			metaChanged ||
			provenanceChanged ||
			!typeMatch ||
			!jsonEqual(existingConfig, refreshedConfig));
	const mergedConfig = {
		...refreshedConfig,
		...(reviewInvalidated ? { connectionReadOnly: false } : {}),
	};
	const configChanged = !jsonEqual(existingConfig, mergedConfig);

	if (
		transportMatch &&
		urlMatch &&
		!configChanged &&
		!schemaChanged &&
		!outputSchemaChanged &&
		!descChanged &&
		!metadataChanged &&
		!provenanceChanged &&
		!(approval && liveRow?.reviewState === "pending") &&
		typeMatch
	) {
		results.push({
			toolName: ct.toolName,
			action: "skipped",
			reason: "Already in sync",
		});
		return;
	}

	if (dryRun) {
		const reasons = [];
		if (!typeMatch) reasons.push("toolTypeId missing");
		if (!transportMatch) reasons.push("config needs update to mcp transport");
		if (!urlMatch) reasons.push("mcpServerUrl changed");
		if (configChanged) reasons.push("managed config changed");
		if (schemaChanged) reasons.push("schema changed");
		if (outputSchemaChanged) reasons.push("output schema changed");
		if (descChanged) reasons.push("description changed");
		if (titleChanged) reasons.push("title changed");
		if (iconsChanged) reasons.push("icons changed");
		if (executionChanged) reasons.push("execution.taskSupport changed");
		if (annotationsChanged) reasons.push("annotations changed");
		if (writeCapabilityChanged) reasons.push("write capability changed");
		if (metaChanged) reasons.push("_meta changed");
		if (provenanceChanged) reasons.push("schema provenance changed");
		results.push({
			toolName: ct.toolName,
			action: "would_update",
			reason: reasons.join(", "),
			schemaSourceHash,
			diff: {
				source: "upstream_mcp",
				before: {
					description: existing.description,
					inputSchema: existing.inputSchema,
					outputSchema: existing.outputSchema,
					schemaSourceHash: existing.schemaSourceHash,
				},
				after: {
					description: ct.description,
					inputSchema,
					outputSchema: effectiveOutputSchema,
					schemaSourceHash,
				},
			},
		});
	} else {
		const approved = liveRow ?? existing;
		const diff: ToolReviewDiff = {
			source: "upstream_mcp",
			before: {
				description: approved.description,
				inputSchema: approved.inputSchema,
				outputSchema: approved.outputSchema,
				schemaSourceHash: approved.schemaSourceHash,
			},
			after: {
				description: ct.description,
				inputSchema,
				outputSchema: effectiveOutputSchema,
				schemaSourceHash,
			},
		};
		const definition: ToolReviewPendingDefinition = {
			toolTypeId: "mcp",
			config: mergedConfig,
			inputSchema,
			outputSchema: effectiveOutputSchema,
			title,
			description: ct.description,
			icons,
			executionTaskSupport,
			annotations: (annotations as ToolAnnotations | null) ?? null,
			writeCapability,
			meta,
			schemaDialect: "json-schema-2020-12",
			schemaSource: "mcp",
			schemaSourceRef,
			schemaSourceHash,
			schemaSyncedAt: now,
		};
		// A tool an owner already approved stays usable with that definition
		// while the change waits for review. Only a change that lets the tool
		// do more (read -> write -> destructive) takes it offline until then.
		const keepApprovedLive =
			(approved.reviewState !== "pending" || approved.reviewPending) &&
			writeCapabilityRank(writeCapability) <=
				writeCapabilityRank(approved.writeCapability);
		const approvedConfig =
			(approved.config as Record<string, unknown> | null) ?? {};
		plannedUpdates.push({
			id: existing.id,
			set: (approval
				? {
						...definition,
						reviewState: "live",
						reviewDiff: { ...diff, approval },
						reviewBatchId,
						reviewPending: null,
						updatedAt: now,
					}
				: keepApprovedLive
					? {
							// Never carry a read-only connection review across a change.
							...(reviewInvalidated &&
							approvedConfig.connectionReadOnly === true
								? {
										config: {
											...approvedConfig,
											connectionReadOnly: false,
										},
									}
								: {}),
							reviewState: "pending",
							reviewDiff: diff,
							reviewBatchId,
							reviewPending: definition,
							updatedAt: now,
						}
					: {
							...definition,
							reviewState: "pending",
							reviewDiff: diff,
							reviewBatchId,
							reviewPending: null,
							updatedAt: now,
						}) as Partial<typeof schemaAppTools.$inferInsert>,
		});
		results.push({
			toolName: ct.toolName,
			action: "updated",
			rowId: existing.id,
			schemaSourceHash,
			...(schemaChanged || outputSchemaChanged ? { schemaChanged: true } : {}),
			diff,
		});
	}
}
