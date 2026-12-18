/**
 * Build and compare an MCP tool row projected from one oRPC contract endpoint.
 * This module owns the row's field defaults, merge rules, and content hashes.
 */
import { createHash } from "node:crypto";
import attentionAppViews from "@tedix/api-contract/assets/attention-app-views.v2.json";
import cliNativeEndpoints from "@tedix/api-contract/assets/cli-native-endpoints.v1.json";
import { TEDI_DURABLE_CODE_TRANSPORT_TIMEOUT_MS } from "@tedix/api-contract/schemas/tedi-durable-code";
import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import {
	deriveToolWriteCapability,
	TEDIX_TOOL_POLICY_META_KEY,
	withDerivedToolOperationalRiskPolicy,
	operatorKindToAnnotations,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { ResolvedContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import type { AppTool } from "@tedix/db/schema";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	LIVENESS_REPORT_ENDPOINTS,
	OPEN_WORLD_ENDPOINTS,
	ORG_INJECT_ROUTERS,
} from "./tool-schema-overrides";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	hasObjectProperty,
	type ProjectedSchemas,
	projectSchemas,
} from "./tool-schema-building";
import {
	generatedToolIdForEndpoint,
	snakeCase,
	titleFromToolId,
} from "./tool-schema-names";

type SchemaColumn = "inputSchema" | "outputSchema";
export type SyncColumn =
	| SchemaColumn
	| "title"
	| "description"
	| "config"
	| "annotations"
	| "writeCapability"
	| "meta"
	| "authRequired"
	| "visibility"
	| "schemaSource"
	| "widget";

export type JsonObject = Record<string, unknown>;
type WidgetOverride = NonNullable<
	ToolSchemaSyncInput["widgetOverrides"]
>[string];

function jsonEqual(left: unknown, right: unknown): boolean {
	return stableStringify(left ?? null) === stableStringify(right ?? null);
}

export async function sha256(value: unknown): Promise<string> {
	// Full projection hashes thousands of small values. Avoid a thread-pool
	// round trip for each digest while keeping the persisted bytes identical.
	return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function asRpcEndpoint(tool: AppTool): string | null {
	const config = tool.config as Record<string, unknown> | null;
	if (config?.transport !== "rpc") return null;
	return typeof config.endpoint === "string" ? config.endpoint : null;
}

function descriptionForEndpoint(endpoint: ResolvedContractEndpoint): string {
	const description = (
		endpoint.route?.mcp?.description ??
		endpoint.route?.description ??
		endpoint.route?.summary ??
		`Tedix oRPC endpoint ${endpoint.router}/${endpoint.procPath}`
	).trim();
	const limit = 300;
	if (description.length <= limit) return description;

	// Keep the full route description in OpenAPI. The tool catalog has a
	// smaller space budget, so end at a sentence when one fits near the limit.
	const prefix = description.slice(0, limit);
	const sentences = [...prefix.matchAll(/[.!?](?=\s)/g)];
	const lastSentence = sentences.at(-1)?.index;
	if (lastSentence !== undefined && lastSentence >= limit / 2)
		return prefix.slice(0, lastSentence + 1);
	const excerpt = description.slice(0, limit - 1);
	const lastSpace = excerpt.search(/\s+\S*$/);
	return `${lastSpace > limit / 2 ? excerpt.slice(0, lastSpace) : excerpt}…`;
}

export function annotationsForEndpoint(
	endpoint: ResolvedContractEndpoint,
	kind?: "read" | "write" | "destructive",
): NonNullable<AppTool["annotations"]> {
	const endpointPath = `${endpoint.router}/${endpoint.procPath}`;
	if (
		endpointPath === "workAgentSessions/listActivity" ||
		endpointPath === "workAgentSessions/listEvents"
	)
		return {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
			untrustedContentHint: true,
		};
	if (kind) {
		// Single source of truth — see operatorKindToAnnotations in
		// packages/api-contract/src/schemas/tool-policy-metadata.ts. Same mapping is used by
		// the retired one-off operator-annotation backfill.
		return {
			...operatorKindToAnnotations(kind),
			openWorldHint: OPEN_WORLD_ENDPOINTS.has(endpointPath),
		};
	}

	const method = endpoint.route?.method?.toUpperCase();
	const proc = snakeCase(endpoint.proc);
	const readOnly =
		// The POST compatibility endpoint returns search sources, not a mutation.
		(endpointPath === "content/answer" && method === "POST") ||
		method === "GET" ||
		/^(get|list|search|query|check|preview|validate|audit|inspect|estimate|read)_?/.test(
			`${proc}_`,
		);
	const destructive =
		method === "DELETE" ||
		/^(delete|remove|destroy|reset|purge)_?/.test(`${proc}_`);

	return {
		readOnlyHint: readOnly,
		destructiveHint: destructive,
		idempotentHint: readOnly || method === "PUT" || method === "DELETE",
		openWorldHint: OPEN_WORLD_ENDPOINTS.has(endpointPath),
	};
}

function mergeGeneratedMeta(
	existing: AppTool | undefined,
	endpoint: string,
): Record<string, unknown> {
	const meta: Record<string, unknown> = {
		...(existing?.meta as Record<string, unknown> | null),
		"com.tedix/schemaSource": "orpc",
		"com.tedix/orpcEndpoint": endpoint,
	};
	// A policy derived from an earlier capability outlives a reclassification
	// (a read once inferred as a write kept "bounded_write" and stayed a write
	// on the wire). A policy that any capability would derive is generated, so
	// it is derived again; a curated policy carries other fields and is kept.
	const { [TEDIX_TOOL_POLICY_META_KEY]: stored, ...rest } = meta;
	if (!stored) return meta;
	// The liveness declaration is code-owned (`withLivenessDeclaration`), so
	// it does not make a derived policy curated.
	const { skipAppliedChangeRecord: _liveness, ...policy } =
		typeof stored === "object" && !Array.isArray(stored)
			? (stored as Record<string, unknown>)
			: {};
	const config = existing?.config ? toJsonRecord(existing.config) : null;
	const generated = (["read", "write", "destructive"] as const).some(
		(writeCapability) =>
			JSON.stringify(
				withDerivedToolOperationalRiskPolicy({
					meta: {},
					config,
					writeCapability,
				})?.[TEDIX_TOOL_POLICY_META_KEY],
			) === JSON.stringify(policy),
	);
	return generated ? rest : meta;
}

/**
 * Set or clear `skipAppliedChangeRecord` on a projected row's policy from
 * `LIVENESS_REPORT_ENDPOINTS`, so removing an endpoint there clears it.
 */
function withLivenessDeclaration(
	meta: ReturnType<typeof withDerivedToolOperationalRiskPolicy>,
	liveness: boolean,
): ReturnType<typeof withDerivedToolOperationalRiskPolicy> {
	const raw = meta?.[TEDIX_TOOL_POLICY_META_KEY];
	if (!meta || !raw || typeof raw !== "object" || Array.isArray(raw))
		return meta;
	const { skipAppliedChangeRecord: _previous, ...policy } = raw;
	return {
		...meta,
		[TEDIX_TOOL_POLICY_META_KEY]: liveness
			? { ...policy, skipAppliedChangeRecord: true }
			: policy,
	};
}

function mergeGeneratedConfig(
	existing: AppTool | undefined,
	endpoint: ResolvedContractEndpoint,
	inputSchema: AppTool["inputSchema"],
	widgetOverride?: WidgetOverride,
): Record<string, unknown> {
	const existingConfig = (existing?.config as JsonObject | null) ?? {};
	const nextConfig: JsonObject = {
		transport: "rpc",
		endpoint: `${endpoint.router}/${endpoint.procPath}`,
		responsePath: "json",
		...(endpoint.route?.method
			? { method: endpoint.route.method.toUpperCase() }
			: {}),
	};
	// Preserve stored opt-ins and the versioned assets’ reviewed native calls
	// (attention views and the CLI's Work verbs). Native dispatch still enforces
	// the caller’s endpoint scopes and the router's own authorization.
	const endpointPath = `${endpoint.router}/${endpoint.procPath}`;
	if (
		existingConfig.nativeDirect === true ||
		attentionAppViews.nativeDirectEndpoints.includes(endpointPath) ||
		cliNativeEndpoints.nativeDirectEndpoints.includes(endpointPath)
	)
		nextConfig.nativeDirect = true;

	if (
		endpoint.router === "tedis" &&
		[
			"runTediDurableCode",
			"approveTediCodeExecution",
			"rollbackTediCodeExecution",
		].includes(endpoint.procPath)
	) {
		const existingTimeout = existingConfig.timeout;
		nextConfig.timeout =
			typeof existingTimeout === "number" && Number.isFinite(existingTimeout)
				? Math.max(TEDI_DURABLE_CODE_TRANSPORT_TIMEOUT_MS, existingTimeout)
				: TEDI_DURABLE_CODE_TRANSPORT_TIMEOUT_MS;
	}

	if (hasObjectProperty(inputSchema, "tediId")) {
		nextConfig.allowExplicitTediId = true;
	}
	if (hasObjectProperty(inputSchema, "appId")) {
		nextConfig.allowExplicitAppId = true;
	}
	// Inject the caller's org for caller-org-scoped sub-collection routes — gated
	// on the ORG_INJECT_ROUTERS allowlist (NOT a path heuristic) so platform-admin
	// cross-org procs like organizations.cancel are never auto-rescoped.
	// The path check still excludes non-org routes in an allowlisted router.
	if (
		ORG_INJECT_ROUTERS.has(endpoint.router) &&
		endpoint.route?.path?.includes("{organizationId}/")
	) {
		nextConfig.injectOrganizationId = true;
	}

	// Keep hand-authored widget projections attached to the tool row.
	for (const key of [
		"layoutId",
		"layoutSpec",
		"responseMap",
		"staticOutput",
		"modelSummaryTemplate",
	]) {
		if (existingConfig[key] !== undefined)
			nextConfig[key] = existingConfig[key];
	}

	if (widgetOverride) {
		nextConfig.layoutId = widgetOverride.layoutId;
		nextConfig.layoutSpec = widgetOverride.layoutSpec;
		if (endpointPath in attentionAppViews.views)
			nextConfig.modelSummaryTemplate = "{markdown}";
	}

	if (attentionAppViews.textSummaryEndpoints.includes(endpointPath))
		nextConfig.modelSummaryTemplate = "{markdown}";
	return nextConfig;
}

/**
 * Bump when a change to the projection reads an existing row differently
 * (`mergeGeneratedConfig`, `mergeGeneratedMeta`, sticky widget columns).
 * Code-only changes to what a fresh row looks like already change the hash.
 */
const TOOL_PROJECTION_REVISION = 1;

export type ProjectionOptions = NonNullable<
	Parameters<typeof buildProjectedTool>[3]
>;

/**
 * Hash of everything the projection derives from code for one endpoint: the
 * row a projection would write with no existing row to merge. Its
 * `schemaSourceHash` already covers the generated schemas, tool id, title,
 * description, config, annotations, meta and widget columns, so a contract,
 * override, or projector change moves it, while existing-row state does not.
 * The planner and the batch both compute it this way, so they always agree.
 */
/**
 * Contract hash for a projection whose schemaSourceHash is already computed —
 * when no stored row exists, the row a sync just built IS the code-derived
 * projection `projectionContractHash` would rebuild from scratch.
 */
export async function projectionContractHashForSourceHash(
	schemaSourceHash: string,
): Promise<string> {
	return sha256({
		revision: TOOL_PROJECTION_REVISION,
		projection: schemaSourceHash,
	});
}

export async function projectionContractHash(
	endpoint: ResolvedContractEndpoint,
	options: ProjectionOptions,
): Promise<string> {
	const { tool } = await buildProjectedTool("", endpoint, undefined, {
		...options,
		contractHash: undefined,
	});
	return projectionContractHashForSourceHash(tool.schemaSourceHash);
}

export async function buildProjectedTool(
	appId: string,
	endpoint: ResolvedContractEndpoint,
	existing?: AppTool,
	options: {
		toolIdOverrides?: Record<string, string>;
		kindOverrides?: Record<string, "read" | "write" | "destructive">;
		widgetOverrides?: ToolSchemaSyncInput["widgetOverrides"];
		/**
		 * Pre-resolved tool id for this endpoint (collision-adjusted by the
		 * caller). Falls back to override → generated when omitted.
		 */
		resolvedToolId?: string;
		/**
		 * Aggressive mode: replace the existing row's tool_id with the
		 * generated/override name instead of preserving it. Renames in place by
		 * row id (upsertTool updates by id first).
		 */
		regenerateToolIds?: boolean;
		/**
		 * Endpoint path -> stored tool_id to retire. An existing row still
		 * carrying that id is renamed in place to the generated/override name.
		 */
		toolIdRenames?: Record<string, string>;
		/** Already-generated JSON Schemas for this endpoint, to avoid a rerun. */
		schemas?: ProjectedSchemas;
		/** Stored on the row so later plans can skip this endpoint. */
		contractHash?: string;
	} = {},
): Promise<{
	tool: Omit<
		AppTool,
		| "id"
		| "createdAt"
		| "updatedAt"
		| "schemaSourceHash"
		| "schemaSyncedAt"
		| "contractHash"
	> & {
		id?: string;
		schemaSourceHash: string;
		schemaSyncedAt: string;
		contractHash: string | null;
	};
	endpointPath: string;
}> {
	const endpointPath = `${endpoint.router}/${endpoint.procPath}`;
	const widgetOverride = options.widgetOverrides?.[endpointPath];
	const { inputSchema, outputSchema } =
		options.schemas ?? projectSchemas(endpoint);
	const generatedToolId =
		options.resolvedToolId ??
		options.toolIdOverrides?.[endpointPath] ??
		generatedToolIdForEndpoint(endpoint);
	// Aggressive mode flips precedence: the generated/override name wins so
	// existing rows are renamed in place. A declared rename does the same for
	// one retired id. Otherwise the existing name is sticky.
	const retiresStoredId =
		existing !== undefined &&
		options.toolIdRenames?.[endpointPath] === existing.toolId;
	const toolId =
		options.regenerateToolIds || retiresStoredId
			? generatedToolId
			: (existing?.toolId ?? generatedToolId);
	const config = mergeGeneratedConfig(
		existing,
		endpoint,
		inputSchema,
		widgetOverride,
	);
	const annotations = annotationsForEndpoint(
		endpoint,
		options.kindOverrides?.[endpointPath],
	);
	const writeCapability = deriveToolWriteCapability(annotations);
	const meta = withLivenessDeclaration(
		withDerivedToolOperationalRiskPolicy({
			meta: toJsonRecord(mergeGeneratedMeta(existing, endpointPath)),
			config: toJsonRecord(config),
			writeCapability,
		}),
		LIVENESS_REPORT_ENDPOINTS.has(endpointPath),
	);
	const widgetRoute = widgetOverride ? `/r/${widgetOverride.layoutId}` : null;
	const widgetKey = widgetOverride ? "render" : (existing?.widgetKey ?? null);
	const schemaSourceHash = await sha256({
		endpoint: endpointPath,
		toolId,
		title: titleFromToolId(toolId),
		description: descriptionForEndpoint(endpoint),
		inputSchema,
		outputSchema,
		config,
		annotations,
		meta,
		authRequired: true,
		visibility: "private",
		widgetKey,
		widgetRoute: widgetRoute ?? existing?.widgetRoute ?? null,
		widgetDescription:
			widgetOverride?.description ?? existing?.widgetDescription ?? null,
	});

	return {
		endpointPath,
		tool: {
			id: existing?.id,
			appId,
			toolId,
			title: titleFromToolId(toolId),
			description: descriptionForEndpoint(endpoint),
			toolTypeId: "rpc",
			inputSchema,
			outputSchema,
			config: toJsonRecord(config),
			icons: existing?.icons ?? null,
			executionTaskSupport: existing?.executionTaskSupport ?? null,
			annotations,
			// First-party oRPC rows are classified at generation time, so the
			// declarative column is populated from the SAME annotations that get
			// persisted — never from the tool name. `kindOverrides` is the
			// genuinely declarative input; the method/prefix branch of
			// annotationsForEndpoint is its fallback, and either way the answer is
			// recorded once here instead of being re-inferred at every gate.
			writeCapability,
			// Owner-declared, never derived: projection keeps whatever is stored.
			actionType: existing?.actionType ?? null,
			// Operator declarations, never inferred from the endpoint.
			sensitiveData: existing?.sensitiveData ?? false,
			publicEgress: existing?.publicEgress ?? false,
			meta: meta == null ? null : toJsonRecord(meta),
			invocationStatus: existing?.invocationStatus ?? null,
			fileParams: existing?.fileParams ?? null,
			adapterScope: existing?.adapterScope ?? "primary",
			resultStrategy: existing?.resultStrategy ?? "merge",
			outputTemplate: existing?.outputTemplate ?? null,
			widgetKey,
			widgetRoute: widgetRoute ?? existing?.widgetRoute ?? null,
			widgetAccessible: widgetOverride
				? true
				: (existing?.widgetAccessible ?? true),
			visibility: "private",
			authRequired: true,
			widgetDescription:
				widgetOverride?.description ?? existing?.widgetDescription ?? null,
			widgetPrefersBorder: widgetOverride
				? null
				: (existing?.widgetPrefersBorder ?? true),
			widgetDomain: existing?.widgetDomain ?? null,
			schemaDialect: "json-schema-2020-12",
			schemaSource: "orpc",
			schemaSourceRef: endpointPath,
			schemaSourceHash,
			schemaSyncedAt: new Date().toISOString(),
			contractHash: options.contractHash ?? null,
			sortOrder: existing?.sortOrder ?? 0,
			enabled: existing?.enabled ?? true,
			reviewState: "live",
			reviewDiff: null,
			reviewBatchId: null,
			reviewPending: null,
		},
	};
}

export function changedProjectionColumns(
	existing: AppTool,
	projected: Awaited<ReturnType<typeof buildProjectedTool>>["tool"],
): SyncColumn[] {
	const changed: SyncColumn[] = [];
	if (existing.title !== projected.title) changed.push("title");
	if ((existing.description ?? null) !== (projected.description ?? null)) {
		changed.push("description");
	}
	if (!jsonEqual(existing.inputSchema, projected.inputSchema)) {
		changed.push("inputSchema");
	}
	if (!jsonEqual(existing.outputSchema, projected.outputSchema)) {
		changed.push("outputSchema");
	}
	if (!jsonEqual(existing.config, projected.config)) changed.push("config");
	if (!jsonEqual(existing.annotations, projected.annotations)) {
		changed.push("annotations");
	}
	// Separate from annotations: rows written before the declarative column
	// existed carry correct annotations and a NULL declaration, and would
	// otherwise report inSync forever without ever being classified.
	if (
		(existing.writeCapability ?? null) !== (projected.writeCapability ?? null)
	) {
		changed.push("writeCapability");
	}
	if (!jsonEqual(existing.meta, projected.meta)) changed.push("meta");
	if ((existing.authRequired ?? false) !== projected.authRequired) {
		changed.push("authRequired");
	}
	if ((existing.visibility ?? "public") !== projected.visibility) {
		changed.push("visibility");
	}
	if (
		existing.schemaDialect !== projected.schemaDialect ||
		existing.schemaSource !== projected.schemaSource ||
		existing.schemaSourceRef !== projected.schemaSourceRef ||
		existing.schemaSourceHash !== projected.schemaSourceHash
	) {
		changed.push("schemaSource");
	}
	if (
		(existing.widgetKey ?? null) !== (projected.widgetKey ?? null) ||
		(existing.widgetRoute ?? null) !== (projected.widgetRoute ?? null) ||
		(existing.widgetDescription ?? null) !==
			(projected.widgetDescription ?? null) ||
		(existing.widgetAccessible ?? true) !==
			(projected.widgetAccessible ?? true) ||
		(existing.widgetPrefersBorder ?? true) !==
			(projected.widgetPrefersBorder ?? true)
	) {
		changed.push("widget");
	}
	return changed;
}

export function targetColumns(
	target: ToolSchemaSyncInput["target"],
): SchemaColumn[] {
	switch (target ?? "both") {
		case "input":
			return ["inputSchema"];
		case "output":
			return ["outputSchema"];
		case "both":
			return ["inputSchema", "outputSchema"];
	}
}
