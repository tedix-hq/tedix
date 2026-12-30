import { normalizeMcpInputSchema } from "@tedix/api-contract/utils/normalize-tool-schema";
import {
	declaredToolClass,
	toolClassDeclarationGap,
} from "@tedix/api-contract/utils/tool-declared-class";
import {
	deriveToolWriteCapability,
	parseToolPolicyMetadata,
	TEDIX_TOOL_POLICY_META_KEY,
	ToolPolicyMetadataSchema,
	type ToolAnnotations,
	withoutToolClassDeclaration,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	appTools as schemaAppTools,
	ToolReviewDiff,
} from "../../schema/tools";
import {
	buildCatalogMcpConnectionAuth,
	firstPartyReleaseHost,
} from "./catalog-mcp-auth";
import { getCatalogAppById } from "./get-app";
import {
	diffExistingCatalogTool,
	type PlannedToolUpdate,
} from "./sync-tools-diff-existing";
import type { loadCatalogToolSync } from "./sync-tools-load";
import type {
	SyncCatalogToolsToAppOptions,
	SyncCatalogToolsToAppResultItem,
} from "./sync-tools-to-app";
import {
	catalogMcpToolSourceHash,
	catalogMcpToolSourceRef,
	ownsCatalogMcpTool,
} from "./mcp-tool-source";
import type { DbClient as Database } from "../../client";
import {
	mcpToolOutputSchema,
	normalizeToolAnnotations,
	titleFromToolName,
} from "./tool-metadata";

type ToolMeta = Record<string, JsonValue> | null;

/**
 * Upstream servers rarely send a Tedix risk tier. When one sends none, a
 * stored row keeps the tier Tedix already gave it; a stated tier still wins,
 * and a new tool without one is still refused.
 */
function withStoredRiskTier(
	meta: ToolMeta,
	storedMetas: (ToolMeta | undefined)[],
): ToolMeta {
	const stated = meta?.[TEDIX_TOOL_POLICY_META_KEY] as
		| Record<string, JsonValue>
		| undefined;
	if (stated?.riskTier || stated?.blastRadius) return meta;
	for (const storedMeta of storedMetas) {
		const stored = parseToolPolicyMetadata(storedMeta);
		if (stored?.riskTier && stored.blastRadius)
			return {
				...meta,
				[TEDIX_TOOL_POLICY_META_KEY]: {
					...stated,
					riskTier: stored.riskTier,
					blastRadius: stored.blastRadius,
				},
			};
	}
	return meta;
}

export async function diffCatalogTools(
	db: Database,
	options: SyncCatalogToolsToAppOptions,
	loaded: Awaited<ReturnType<typeof loadCatalogToolSync>>,
) {
	const { catalogAppId, appId, dryRun, disableRemoved = true } = options;
	const {
		catalogApp,
		targetApp,
		catalogTools,
		existingTools,
		mcpServerUrl,
		tenantMcpEndpointRequired,
		effectiveConnectionProviderId,
		effectiveConnectionScope,
		effectiveConnectionScopes,
		effectiveWriteCapabilityOverrides,
		connectionProvider,
	} = loaded;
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
	const plannedUpdates: PlannedToolUpdate[] = [];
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

		const writeCapability =
			declaredWriteCapability ?? existing?.writeCapability;
		// The source hash above covers only what upstream sent.
		const rowMeta =
			existing && writeCapability !== "read"
				? withStoredRiskTier(meta, [existing.meta, liveRow?.meta])
				: meta;
		const gap = toolClassDeclarationGap({ writeCapability, meta: rowMeta });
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

		diffExistingCatalogTool({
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
			meta: rowMeta,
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
		});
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

	return {
		plannedInserts,
		plannedUpdates,
		plannedDisables,
		results,
		errors,
		now,
	};
}
