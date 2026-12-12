import type {
	OpenApiImportInput,
	OpenApiImportResult,
} from "@tedix/api-contract/schemas/catalog-maintenance";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbClient } from "@tedix/db/client";
import { getAppById, updateApp } from "@tedix/db/queries/app-records";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { type JsonObject, withoutUndefined } from "./openapi-schema-normalize";

type StoredOpenApiSyncConfig = Partial<
	Pick<
		OpenApiImportInput,
		| "spec"
		| "specUrl"
		| "supplementalSpecUrls"
		| "baseUrl"
		| "namespace"
		| "connectionProviderId"
		| "connectionScope"
		| "authScopes"
		| "authHeader"
		| "authTemplate"
		| "authEncoding"
		| "staticHeaders"
		| "includeOperationIds"
		| "includePathPrefixes"
		| "excludePathPrefixes"
		| "stripPathPrefixes"
		| "pathReplacements"
		| "widgetDefaults"
		| "widgetOverrides"
		| "replaceExisting"
	>
> & {
	enabled?: boolean;
	lastSyncedAt?: string;
	lastError?: string;
	lastResult?: JsonObject;
};
export type ResolvedOpenApiImportInput = OpenApiImportInput & {
	baseUrl: string;
	specUrl?: string;
};

function readStoredSyncConfig(metadata: unknown): StoredOpenApiSyncConfig {
	if (!isRecord(metadata)) return {};
	const mcpConfig = isRecord(metadata.mcpConfig) ? metadata.mcpConfig : {};
	return isRecord(mcpConfig.openApiSync) ? mcpConfig.openApiSync : {};
}

/** `undefined` keeps the stored allowlist; an explicit `null` removes it. */
function clearableAllowlist(
	supplied: readonly string[] | null | undefined,
	stored: readonly string[] | null | undefined,
): string[] | undefined {
	if (supplied === null) return undefined;
	if (supplied) return [...supplied];
	return stored ? [...stored] : undefined;
}

export function mergeStoredOpenApiImportInput(
	input: OpenApiImportInput,
	stored: StoredOpenApiSyncConfig,
): OpenApiImportInput {
	const sourceExplicitlyReplaced =
		input.spec !== undefined || input.specUrl !== undefined;
	return {
		...stored,
		...input,
		spec: sourceExplicitlyReplaced ? input.spec : stored.spec,
		specUrl: sourceExplicitlyReplaced ? input.specUrl : stored.specUrl,
		supplementalSpecUrls: sourceExplicitlyReplaced
			? input.supplementalSpecUrls
			: (input.supplementalSpecUrls ?? stored.supplementalSpecUrls),
		baseUrl: input.baseUrl ?? stored.baseUrl,
		namespace: input.namespace ?? stored.namespace,
		connectionProviderId:
			input.connectionProviderId ?? stored.connectionProviderId,
		connectionScope: input.connectionScope ?? stored.connectionScope,
		authScopes: input.authScopes ?? stored.authScopes,
		authHeader: input.authHeader ?? stored.authHeader,
		authTemplate: input.authTemplate ?? stored.authTemplate,
		authEncoding: input.authEncoding ?? stored.authEncoding,
		staticHeaders: input.staticHeaders ?? stored.staticHeaders,
		// An allowlist is cleared by passing null, kept by omitting it. Without an
		// explicit clear these were impossible to undo: the resolved value is what
		// gets persisted, so a filter supplied once was written back on every later
		// sync and quietly excluded every endpoint added afterwards.
		includeOperationIds: clearableAllowlist(
			input.includeOperationIds,
			stored.includeOperationIds,
		),
		includePathPrefixes: clearableAllowlist(
			input.includePathPrefixes,
			stored.includePathPrefixes,
		),
		excludePathPrefixes:
			input.excludePathPrefixes ?? stored.excludePathPrefixes,
		stripPathPrefixes: input.stripPathPrefixes ?? stored.stripPathPrefixes,
		pathReplacements: input.pathReplacements ?? stored.pathReplacements,
		widgetDefaults: input.widgetDefaults ?? stored.widgetDefaults,
		widgetOverrides: input.widgetOverrides ?? stored.widgetOverrides,
		replaceExisting: input.replaceExisting ?? true,
	};
}

export async function resolveImportInput(
	db: DbClient,
	input: OpenApiImportInput,
): Promise<{
	appMetadata: JsonObject;
	resolved: ResolvedOpenApiImportInput;
}> {
	const app = await getAppById(db, input.appId);
	if (!app) throw new Error(`App not found: ${input.appId}`);
	if (app.slug === "tedix") {
		throw new Error(
			"OpenAPI imports must target an external/customer app, not the Tedix platform admin app.",
		);
	}

	const appMetadata = isRecord(app.metadata) ? app.metadata : {};
	const stored = readStoredSyncConfig(appMetadata);
	const resolved = mergeStoredOpenApiImportInput(input, stored);

	if (!resolved.specUrl && !resolved.spec) {
		throw new Error(
			"Either specUrl/spec input or metadata.mcpConfig.openApiSync.specUrl must be provided",
		);
	}
	if (!resolved.baseUrl) {
		throw new Error(
			"baseUrl input or metadata.mcpConfig.openApiSync.baseUrl must be provided",
		);
	}

	return {
		appMetadata,
		resolved: resolved as ResolvedOpenApiImportInput,
	};
}

export async function persistOpenApiSyncConfig(
	db: DbClient,
	input: ResolvedOpenApiImportInput,
	appMetadata: JsonObject,
	result: Omit<OpenApiImportResult, "items">,
): Promise<void> {
	await updateApp(db, input.appId, {
		metadata: buildOpenApiSyncMetadata(appMetadata, input, result),
	});
}

export function buildOpenApiSyncMetadata(
	appMetadata: JsonObject,
	input: ResolvedOpenApiImportInput,
	result: Omit<OpenApiImportResult, "items">,
	syncedAt = new Date().toISOString(),
): AppMetadata {
	const mcpConfig = isRecord(appMetadata.mcpConfig)
		? appMetadata.mcpConfig
		: {};
	const openApiSync: StoredOpenApiSyncConfig = {
		enabled: true,
		spec: input.spec,
		specUrl: input.specUrl,
		supplementalSpecUrls: input.supplementalSpecUrls,
		baseUrl: input.baseUrl,
		namespace: input.namespace,
		connectionProviderId: input.connectionProviderId,
		connectionScope: input.connectionScope ?? "tenant",
		authScopes: input.authScopes,
		authHeader: input.authHeader,
		authTemplate: input.authTemplate,
		authEncoding: input.authEncoding,
		staticHeaders: input.staticHeaders,
		includeOperationIds: input.includeOperationIds,
		includePathPrefixes: input.includePathPrefixes,
		excludePathPrefixes: input.excludePathPrefixes,
		stripPathPrefixes: input.stripPathPrefixes,
		pathReplacements: input.pathReplacements,
		widgetDefaults: input.widgetDefaults,
		widgetOverrides: input.widgetOverrides,
		replaceExisting: input.replaceExisting !== false,
		lastSyncedAt: syncedAt,
		lastError: undefined,
		lastResult: {
			totalOperations: result.totalOperations,
			planned: result.planned,
			created: result.created,
			updated: result.updated,
			deleted: result.deleted,
			inSync: result.inSync,
			failed: result.failed,
		},
	};
	const nextMcpConfig = { ...mcpConfig };

	// OpenAPI-generated external tools store their credential provider on each
	// generated tool config. A top-level connectionLabel is legacy metadata.
	delete nextMcpConfig.connectionLabel;

	return withoutUndefined({
		...appMetadata,
		mcpConfig: {
			...nextMcpConfig,
			openApiSync,
		},
	}) as AppMetadata;
}
