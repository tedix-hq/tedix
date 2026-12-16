/**
 * App Catalog Queries — Sync catalog tools to app.
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import {
	declaredToolClass,
	toolClassDeclarationGap,
} from "@tedix/api-contract/utils/tool-declared-class";
import type { ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import type {
	ToolAnnotations,
	ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	deriveToolWriteCapability,
	TEDIX_TOOL_POLICY_META_KEY,
	ToolPolicyMetadataSchema,
	withoutToolClassDeclaration,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
	apps as schemaApps,
	appTools as schemaAppTools,
} from "../../schema/index";
import { catalogTables } from "./catalog-tables";
import type {
	ToolReviewDiff,
	ToolReviewPendingDefinition,
} from "../../schema/tools";
import { batchNonEmpty } from "../../utils/batch";
import { getConnectionProviderByDescopeAppId } from "../connection-providers";
import { getCatalogAppById } from "./get-app";
import { getCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import {
	CatalogProxyAppToolMutationError,
	type ConnectionScope,
	catalogMcpToolSourceHash,
	catalogMcpToolSourceRef,
	type Database,
	hasAggregateAppOverlay,
	inferCatalogConnectionScope,
	jsonEqual,
	mcpToolOutputSchema,
	normalizeMcpInputSchema,
	normalizeToolAnnotations,
	ownsCatalogMcpTool,
	readAppMcpConfig,
	titleFromToolName,
} from "./tool-source-policy";

// =============================================================================
// SYNC CATALOG TOOLS TO APP (catalog → app tool rows)
// =============================================================================

const WRITE_CAPABILITY_RANK: Record<string, number> = {
	read: 0,
	write: 1,
	destructive: 2,
};

/** Undeclared capability is treated as write-capable, like every other gate. */
function writeCapabilityRank(capability: string | null | undefined) {
	return capability ? (WRITE_CAPABILITY_RANK[capability] ?? 1) : 1;
}

export interface FirstPartyRelease {
	mcpServerUrl: string;
	deployedSha: string;
}

/** Fixed release boundary; tenant host settings cannot extend it. */
export function firstPartyReleaseHost(endpoint: string): string | undefined {
	const url = URL.parse(endpoint);
	if (
		!url ||
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		url.hash ||
		url.pathname.replace(/\/+$/, "") !== "/mcp"
	)
		return undefined;
	return [
		"builder.tedix.dev",
		"mcp.tedix.dev",
		"tedix-unified.mcp.tedix.dev",
	].includes(url.hostname)
		? url.hostname
		: undefined;
}

export interface SyncCatalogToolsToAppOptions {
	catalogAppId: string;
	appId: string;
	mcpServerUrl: string;
	connectionProviderId?: string;
	connectionScope?: ConnectionScope;
	connectionScopes?: string[];
	/**
	 * Operator-declared capabilities keyed by catalog tool name, consulted when
	 * upstream annotations classify nothing. The target app's
	 * `mcpConfig.writeCapabilityOverrides` supplies the same declarations;
	 * this option wins on a name collision.
	 */
	writeCapabilityOverrides?: Record<string, ToolWriteCapability>;
	/** Internal proof from a platform-authenticated scan and main ancestry check; never caller input. */
	firstPartyRelease?: FirstPartyRelease;
	dryRun: boolean;
	disableRemoved?: boolean;
	/** Internal dry-run support for createBaseAppFromCatalog planning. */
	targetAppOverride?: typeof schemaApps.$inferSelect;
	/** Internal dry-run support for createBaseAppFromCatalog planning. */
	existingToolsOverride?: Array<typeof schemaAppTools.$inferSelect>;
}

export interface SyncCatalogToolsToAppResultItem {
	toolName: string;
	action:
		| "created"
		| "updated"
		| "disabled"
		| "skipped"
		| "would_create"
		| "would_update"
		| "would_disable";
	reason?: string;
	rowId?: string;
	schemaSourceHash?: string;
	schemaChanged?: true;
	diff?: ToolReviewDiff;
}

export function buildCatalogMcpConnectionAuth(input: {
	connectionProviderId?: string;
	connectionScope: ConnectionScope;
	connectionScopes?: string[];
	credentialProfile?: ConnectionCredentialProfile;
	clientCredentialsTokenUrl?: string | null;
}): ToolConfig["auth"] | undefined {
	if (!input.connectionProviderId) return undefined;

	return {
		type: "connection",
		connectionId: input.connectionProviderId,
		scope: input.connectionScope,
		credentialScope: input.connectionScope,
		...(input.connectionScope === "hybrid"
			? { credentialPreference: "user-first" as const }
			: {}),
		...(input.connectionScopes?.length
			? { scopes: input.connectionScopes }
			: {}),
		...(input.credentialProfile?.authHeader
			? { header: input.credentialProfile.authHeader }
			: {}),
		...(input.credentialProfile?.authTemplate
			? { template: input.credentialProfile.authTemplate }
			: {}),
		...(input.credentialProfile?.authEncoding
			? { encoding: input.credentialProfile.authEncoding }
			: {}),
		...(input.clientCredentialsTokenUrl
			? {
					clientCredentials: {
						tokenUrl: input.clientCredentialsTokenUrl,
					},
				}
			: {}),
	};
}

export async function syncCatalogToolsToApp(
	db: Database,
	options: SyncCatalogToolsToAppOptions,
): Promise<{
	catalogAppId: string;
	catalogAppName: string;
	appId: string;
	appName: string;
	organizationId: string;
	mcpServerUrl: string;
	dryRun: boolean;
	results: SyncCatalogToolsToAppResultItem[];
	errors: string[];
	summary: string;
}> {
	const {
		catalogAppId,
		appId,
		mcpServerUrl: requestedMcpServerUrl,
		connectionProviderId,
		connectionScope,
		connectionScopes,
		writeCapabilityOverrides,
		dryRun,
		disableRemoved = true,
		targetAppOverride,
		existingToolsOverride,
	} = options;

	const { apps, appTools, skillEntries } = catalogTables(db);
	const catalogApp = await getCatalogAppById(db, catalogAppId);
	if (!catalogApp) {
		throw new Error(`Catalog app not found: ${catalogAppId}`);
	}

	if ((targetAppOverride || existingToolsOverride) && !dryRun) {
		throw new Error("Internal sync overrides are only valid for dry runs");
	}

	const targetAppRows = targetAppOverride
		? [targetAppOverride]
		: await db.select().from(apps).where(eq(apps.id, appId)).limit(1);
	const targetApp = targetAppRows[0];
	if (!targetApp) {
		throw new Error(`Base/custom app not found: ${appId}`);
	}
	if (hasAggregateAppOverlay(targetApp)) {
		throw new CatalogProxyAppToolMutationError(
			`Refusing to sync catalog tools into proxy app "${targetApp.name}" (${appId}). ` +
				`Proxy apps must keep zero app_tools rows and inherit tools through mcpConfig.aggregateApps. ` +
				`Sync the platform base app or create an explicit custom fork without aggregateApps.`,
		);
	}
	const targetMcpConfig = readAppMcpConfig(targetApp);
	const tenantMcpEndpointRequired =
		targetMcpConfig.tenantMcpEndpointRequired === true;
	const mcpServerUrl = tenantMcpEndpointRequired ? "" : requestedMcpServerUrl;
	const targetMetadata =
		typeof targetApp.metadata === "object" && targetApp.metadata !== null
			? (targetApp.metadata as Record<string, unknown>)
			: {};
	const targetStoredMcpConfig =
		typeof targetMetadata.mcpConfig === "object" &&
		targetMetadata.mcpConfig !== null
			? (targetMetadata.mcpConfig as Record<string, unknown>)
			: {};
	const effectiveConnectionProviderId =
		connectionProviderId ?? targetMcpConfig.connectionProviderId;
	const effectiveConnectionScope = inferCatalogConnectionScope(
		catalogApp,
		connectionScope,
		targetMcpConfig.connectionScope,
	);
	const effectiveConnectionScopes =
		connectionScopes ?? targetMcpConfig.connectionScopes;
	// Explicit declarations keyed by catalog tool name. The per-call option wins
	// over the declarations stored on the target app.
	const effectiveWriteCapabilityOverrides: Record<string, ToolWriteCapability> =
		{
			...targetMcpConfig.writeCapabilityOverrides,
			...writeCapabilityOverrides,
		};
	const connectionProvider = effectiveConnectionProviderId
		? await getConnectionProviderByDescopeAppId(
				db,
				effectiveConnectionProviderId,
			)
		: undefined;

	const catalogTools = await getCatalogMcpTools(db, catalogAppId, {
		includeRemoved: false,
	});
	if (catalogTools.length === 0) {
		return {
			catalogAppId,
			catalogAppName: catalogApp.name,
			appId,
			appName: targetApp.name,
			organizationId: targetApp.organizationId,
			mcpServerUrl,
			dryRun,
			results: [],
			errors: [],
			summary: "No active catalog tools found",
		};
	}

	const existingTools =
		existingToolsOverride ??
		(await db.select().from(appTools).where(eq(appTools.appId, appId)));
	const existingByToolId = new Map(existingTools.map((t) => [t.toolId, t]));
	// Deleting a catalog entry unlinks its base app (ON DELETE SET NULL) but
	// leaves the dead id in each tool row. The entry that now serves the same
	// endpoint takes those rows over; rows of a live entry still conflict.
	const ownerExists = new Map<string, Promise<boolean>>();
	const ownerIsGone = async (tool: (typeof existingTools)[number]) => {
		const config = (tool.config as Record<string, unknown> | null) ?? {};
		const owner = config.mcpServerId;
		if (
			config.transport !== "mcp" ||
			typeof owner !== "string" ||
			typeof config.mcpServerUrl !== "string" ||
			URL.parse(config.mcpServerUrl)?.href !== URL.parse(mcpServerUrl)?.href
		)
			return false;
		let exists = ownerExists.get(owner);
		if (!exists) {
			exists = getCatalogAppById(db, owner).then(Boolean);
			ownerExists.set(owner, exists);
		}
		return !(await exists);
	};

	const catalogToolNames = new Set(catalogTools.map((t) => t.toolName));
	const results: SyncCatalogToolsToAppResultItem[] = [];
	const errors: string[] = [];
	const now = new Date().toISOString();
	const reviewBatchId = crypto.randomUUID();
	const release = options.firstPartyRelease;
	const storedEndpoint = catalogApp.mcpEndpointNormalized ?? catalogApp.baseUrl;
	const autoApprove =
		catalogApp.toolSource === "upstream_mcp" &&
		release &&
		firstPartyReleaseHost(mcpServerUrl) &&
		storedEndpoint &&
		URL.parse(storedEndpoint)?.href === new URL(mcpServerUrl).href &&
		release.mcpServerUrl === mcpServerUrl &&
		/^[a-f0-9]{40}$/.test(release.deployedSha);
	const approval = autoApprove
		? {
				approvedBy: "system:first-party-release" as const,
				deployedSha: release.deployedSha,
				approvedAt: now,
			}
		: undefined;

	const authConfig = buildCatalogMcpConnectionAuth({
		connectionProviderId: effectiveConnectionProviderId,
		connectionScope: effectiveConnectionScope,
		connectionScopes: effectiveConnectionScopes,
		credentialProfile: connectionProvider?.credentialProfile,
		// Catalog apps backed by a client_credentials M2M provider
		// need the raw connection credential exchanged for a bearer at request
		// time. Re-derive this from the catalog row on every sync so a re-sync
		// never silently drops it (previously wiped by the auth-overwrite below).
		clientCredentialsTokenUrl: catalogApp.scanClientCredentialsTokenUrl,
	});

	// Collect all planned mutations, then execute atomically in a D1 batch.
	const plannedInserts: (typeof schemaAppTools.$inferInsert)[] = [];
	const plannedUpdates: Array<{
		id: string;
		set: Partial<typeof schemaAppTools.$inferInsert>;
	}> = [];
	const plannedDisables: string[] = [];

	for (const ct of catalogTools) {
		// The row's columns hold the approved (live) definition. A change still
		// waiting for review is the newest known definition, so compare against
		// it; otherwise every sync would re-raise the same review.
		const liveRow = existingByToolId.get(ct.toolName);
		const existing = liveRow?.reviewPending
			? { ...liveRow, ...liveRow.reviewPending }
			: liveRow;
		const reject = (reason: string) => {
			results.push({ toolName: ct.toolName, action: "skipped", reason });
			errors.push(reason);
			// A previously imported definition must not stay callable after rejection.
			if (!dryRun && liveRow && ownsCatalogMcpTool(liveRow, catalogAppId)) {
				plannedDisables.push(liveRow.id);
			}
		};
		const inputSchema = normalizeMcpInputSchema(ct.inputSchema);
		const title = ct.title ?? titleFromToolName(ct.toolName);
		const icons = ct.icons ?? null;
		const executionTaskSupport = ct.executionTaskSupport ?? null;
		const annotations = normalizeToolAnnotations(ct.annotations);
		// Declarative classification, derived ONCE from the upstream annotations
		// and persisted alongside them. Everything downstream (the Kernel write
		// planner, the apps/mcp destructive gate) reads a column instead of
		// re-inferring capability from the tool NAME. An upstream server that
		// sends no classifying annotations derives NULL; the override map is the
		// declaration of last resort, and a new row with neither is refused
		// rather than born UNDECLARED.
		const derivedWriteCapability = deriveToolWriteCapability(
			annotations as ToolAnnotations | null,
		);
		const declaredWriteCapability =
			derivedWriteCapability ??
			effectiveWriteCapabilityOverrides[ct.toolName] ??
			null;
		const outputSchema = mcpToolOutputSchema(
			ct.outputSchema,
			annotations as ToolAnnotations | null,
		);
		// An upstream server cannot declare its own tools' class to Tedix.
		const meta =
			existing && declaredToolClass(existing)
				? existing.meta
				: withoutToolClassDeclaration(ct.meta ?? null);
		const policy = meta?.[TEDIX_TOOL_POLICY_META_KEY];
		if (policy !== undefined) {
			const parsed = ToolPolicyMetadataSchema.safeParse(policy);
			if (!parsed.success) {
				const reason = `Tool ${ct.toolName} has invalid policy: ${parsed.error.message}`;
				reject(reason);
				continue;
			}
		}
		const schemaSourceRef = catalogMcpToolSourceRef(catalogAppId, ct.toolName);
		const schemaSourceHash = await catalogMcpToolSourceHash({
			toolName: ct.toolName,
			title,
			description: ct.description,
			inputSchema,
			outputSchema,
			icons,
			executionTaskSupport,
			annotations: (annotations as ToolAnnotations | null) ?? null,
			meta,
		});

		const gap = toolClassDeclarationGap({
			writeCapability: declaredWriteCapability ?? existing?.writeCapability,
			meta,
		});
		if (gap && (declaredWriteCapability !== null || existing)) {
			reject(`Tool ${ct.toolName} ${gap}.`);
			continue;
		}

		const toolConfig = {
			transport: "mcp" as const,
			mcpServerUrl,
			...(tenantMcpEndpointRequired ? { tenantMcpEndpointRequired: true } : {}),
			mcpToolName: ct.toolName,
			mcpServerId: catalogAppId,
			...(authConfig && !tenantMcpEndpointRequired ? { auth: authConfig } : {}),
		};

		if (
			existing &&
			!ownsCatalogMcpTool(existing, catalogAppId) &&
			!(await ownerIsGone(existing))
		) {
			const reason = `Tool id conflict: "${ct.toolName}" already exists on ${targetApp.name} but is not owned by catalog app ${catalogAppId}`;
			reject(reason);
			continue;
		}

		if (!existing) {
			if (declaredWriteCapability === null) {
				const reason =
					`Tool "${ct.toolName}" has no declared write capability: upstream ` +
					`sent no classifying annotations and no override covers it. Declare ` +
					`it via mcpConfig.writeCapabilityOverrides on the app or the ` +
					`writeCapabilityOverrides sync option.`;
				reject(reason);
				continue;
			}
			const diff: ToolReviewDiff = {
				source: "upstream_mcp",
				before: null,
				after: {
					description: ct.description,
					inputSchema,
					outputSchema,
					schemaSourceHash,
				},
			};
			if (dryRun) {
				results.push({
					toolName: ct.toolName,
					action: "would_create",
					schemaSourceHash,
					diff,
				});
			} else {
				const rowId = crypto.randomUUID();
				plannedInserts.push({
					id: rowId,
					appId,
					toolTypeId: "mcp",
					toolId: ct.toolName,
					title,
					description: ct.description,
					inputSchema: inputSchema,
					outputSchema: outputSchema,
					config: toolConfig,
					icons,
					executionTaskSupport,
					annotations: (annotations as ToolAnnotations | null) ?? null,
					// Insert: no existing row, so nothing to preserve. The null case
					// was refused above — a new row is never born UNDECLARED.
					writeCapability: declaredWriteCapability,
					meta,
					schemaDialect: "json-schema-2020-12",
					schemaSource: "mcp",
					schemaSourceRef,
					schemaSourceHash,
					schemaSyncedAt: now,
					enabled: true,
					reviewState: approval ? "live" : "pending",
					reviewDiff: { ...diff, ...(approval ? { approval } : {}) },
					reviewBatchId,
					sortOrder: 0,
					visibility: "public",
					createdAt: now,
					updatedAt: now,
				} as typeof schemaAppTools.$inferInsert);
				results.push({
					toolName: ct.toolName,
					action: "created",
					rowId,
					schemaSourceHash,
					diff,
				});
			}
			continue;
		}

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
			continue;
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
				...(schemaChanged || outputSchemaChanged
					? { schemaChanged: true }
					: {}),
				diff,
			});
		}
	}

	if (disableRemoved) {
		// Check for app_tools owned by this catalog app that are no longer in the
		// catalog snapshot. Do not disable same-name tools from other upstreams or
		// local/custom app tools.
		for (const existing of existingTools) {
			if (!ownsCatalogMcpTool(existing, catalogAppId)) continue;
			if (catalogToolNames.has(existing.toolId)) continue;

			if (dryRun) {
				results.push({
					toolName: existing.toolId,
					action: "would_disable",
					reason: "Not in catalog (removed upstream)",
				});
			} else {
				plannedDisables.push(existing.id);
				results.push({
					toolName: existing.toolId,
					action: "disabled",
					reason: "Not in catalog (removed upstream)",
				});
			}
		}
	}

	const mutationStatements: BatchItem<"sqlite">[] = [];

	// Materialized base/custom apps execute through app_tools rows. Keep the
	// upstream endpoint on tool config only so preview/scope code does not treat
	// the app shell as an unresolved upstream proxy.
	if (typeof targetStoredMcpConfig.upstreamMcpUrl === "string" && !dryRun) {
		const materializedMcpConfig = { ...targetStoredMcpConfig };
		delete materializedMcpConfig.upstreamMcpUrl;
		mutationStatements.push(
			db
				.update(apps)
				.set({
					metadata: {
						...targetMetadata,
						mcpConfig: materializedMcpConfig,
					},
					updatedAt: now,
				})
				.where(eq(apps.id, appId)),
		);
	}

	if (!dryRun) {
		for (const values of plannedInserts) {
			mutationStatements.push(db.insert(appTools).values(values));
		}
		for (const { id, set } of plannedUpdates) {
			mutationStatements.push(
				db.update(appTools).set(set).where(eq(appTools.id, id)),
			);
		}
		for (const id of plannedDisables) {
			mutationStatements.push(
				db
					.update(appTools)
					.set({ enabled: false, updatedAt: now })
					.where(eq(appTools.id, id)),
			);
		}
	}

	// Official MCP servers can expose dozens or hundreds of tools. Sequential
	// writes consume one Worker subrequest per tool and previously left the
	// DataForSEO base app with 2 of 89 rows when the request deadline fired.
	// D1 batch is the supported transaction primitive and makes the app-shell
	// materialization plus all tool mutations one database round trip.
	if (mutationStatements.length > 0) {
		await db.batch(batchNonEmpty(mutationStatements));
	}

	// Repair orphaned skill→tool references: when tools are recreated with new UUIDs,
	// skills scoped to this app may still reference the old UUIDs.
	if (!dryRun) {
		const currentTools = await db
			.select()
			.from(appTools)
			.where(eq(appTools.appId, appId));
		const currentUUIDs = new Set(currentTools.map((t) => t.id));
		const toolIdToUUID = new Map(currentTools.map((t) => [t.toolId, t.id]));

		const appSkills = await db
			.select()
			.from(skillEntries)
			.where(eq(skillEntries.appId, appId));

		const oldUUIDToToolId = new Map(existingTools.map((t) => [t.id, t.toolId]));

		const skillRepairStatements: BatchItem<"sqlite">[] = [];
		for (const skill of appSkills) {
			const refs = skill.toolIds;
			if (!refs || refs.length === 0) continue;
			const hasOrphan = refs.some((uuid) => !currentUUIDs.has(uuid));
			if (!hasOrphan) continue;

			const repaired = refs.map((uuid) => {
				if (currentUUIDs.has(uuid)) return uuid;
				const logicalId = oldUUIDToToolId.get(uuid);
				if (logicalId && toolIdToUUID.has(logicalId))
					return toolIdToUUID.get(logicalId)!;
				return uuid;
			});
			if (JSON.stringify(repaired) !== JSON.stringify(refs)) {
				skillRepairStatements.push(
					db
						.update(skillEntries)
						.set({
							toolIds: repaired,
							updatedAt: now,
						})
						.where(eq(skillEntries.id, skill.id)),
				);
			}
		}
		if (skillRepairStatements.length > 0) {
			await db.batch(batchNonEmpty(skillRepairStatements));
		}
	}

	const created = results.filter(
		(r) => r.action === "created" || r.action === "would_create",
	).length;
	const updated = results.filter(
		(r) => r.action === "updated" || r.action === "would_update",
	).length;
	const disabled = results.filter(
		(r) => r.action === "disabled" || r.action === "would_disable",
	).length;
	const skipped = results.filter((r) => r.action === "skipped").length;
	const prefix = dryRun ? "[DRY RUN] " : "";
	const summary = `${prefix}${created} created, ${updated} updated, ${disabled} disabled, ${skipped} skipped, ${errors.length} rejected (${catalogTools.length} catalog tools)`;

	return {
		catalogAppId,
		catalogAppName: catalogApp.name,
		appId,
		appName: targetApp.name,
		organizationId: targetApp.organizationId,
		mcpServerUrl,
		dryRun,
		results,
		errors,
		summary,
	};
}
