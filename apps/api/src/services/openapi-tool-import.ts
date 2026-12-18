import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import type {
	OpenApiImportInput,
	OpenApiImportResult,
} from "@tedix/api-contract/schemas/catalog-openapi";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { DbClient } from "@tedix/db/client";
import {
	type PortableWebMcpReconciliation,
	reconcilePublishedWebMcpProfiles,
} from "./reconcile-portable-webmcp-profiles";
import { getAppById } from "@tedix/db/queries/app-records";
import {
	deleteTool,
	getToolsByAppId,
	upsertTool,
} from "@tedix/db/queries/tools/app-tools";
import type { ToolReviewDiff } from "@tedix/db/schema/tools";
import { toJsonRecord } from "@tedix/db/utils/json";
import { parse as parseYaml } from "yaml";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	endpointKey,
	generatedOpenApiPath,
	inputSchemaForOperation,
	isJsonContentType,
	matchesPathPrefix,
	mergeOpenApiSpecs,
	normalizeToolId,
	operationDescription,
	operationRequiresAuth,
	operations,
	parameterNamesByLocation,
	pathToToolName,
	providerManagedCredentialHeaderNames,
	queryArrayFormats,
	removedPathParameterNames,
	requestBodyInfo,
	responseInfo,
	runtimeOnlyParameterNames,
	titleFromName,
	toEndpoint,
	toolRequestContentType,
} from "./openapi-operations";
import {
	type JsonObject,
	binaryResponseOutputSchema,
	collectTopLevelFileParams,
	normalizeOpenApiSchema,
	requestBodyParamForSchema,
	structuredOutputSchema,
	withoutUndefined,
} from "./openapi-schema-normalize";
import {
	persistOpenApiSyncConfig,
	resolveImportInput,
} from "./openapi-sync-config";
import {
	defaultOpenApiWidgetForOutput,
	widgetDefaultsForTool,
} from "./openapi-widget-defaults";

const OPENAPI_CONFIG_OVERLAY_KEYS = ["layoutId", "layoutSpec"] as const;
const MAX_OPENAPI_SPEC_BYTES = 5 * 1024 * 1024;
const OPENAPI_SPEC_FETCH_TIMEOUT_MS = 30_000;

function jsonEqual(a: unknown, b: unknown): boolean {
	return stableStringify(a ?? null) === stableStringify(b ?? null);
}

function mergeOpenApiConfigOverlay(
	generatedConfig: ToolConfig & JsonObject,
	existingConfig: unknown,
	options: { preserveWidgetProjection?: boolean } = {
		preserveWidgetProjection: true,
	},
): ToolConfig & JsonObject {
	if (!isRecord(existingConfig)) return generatedConfig;

	if (options.preserveWidgetProjection === false) return generatedConfig;

	const overlay = Object.fromEntries(
		OPENAPI_CONFIG_OVERLAY_KEYS.flatMap((key) =>
			existingConfig[key] === undefined ? [] : [[key, existingConfig[key]]],
		),
	);

	return {
		...generatedConfig,
		...overlay,
	};
}

function annotationsForMethod(method: string): {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
} {
	const normalizedMethod = method.toUpperCase();
	return {
		readOnlyHint: normalizedMethod === "GET",
		destructiveHint: normalizedMethod === "DELETE",
		idempotentHint: ["GET", "PUT", "DELETE"].includes(normalizedMethod),
		openWorldHint: true,
	};
}

function writeCapabilityForMethod(
	method: string,
): "read" | "write" | "destructive" {
	const normalizedMethod = method.toUpperCase();
	if (normalizedMethod === "GET") return "read";
	if (normalizedMethod === "DELETE") return "destructive";
	return "write";
}

async function parseOpenApiSpecResponse(
	response: Response,
	signal?: AbortSignal,
): Promise<unknown> {
	const declaredBytes = Number(response.headers.get("content-length"));
	if (
		Number.isFinite(declaredBytes) &&
		declaredBytes > MAX_OPENAPI_SPEC_BYTES
	) {
		throw new Error(
			`OpenAPI spec is ${declaredBytes} bytes; maximum is ${MAX_OPENAPI_SPEC_BYTES}. Publish a service-specific or pre-filtered spec before enabling scheduled sync.`,
		);
	}

	const reader = response.body?.getReader();
	if (!reader) throw new Error("OpenAPI spec response has no body");
	const decoder = new TextDecoder();
	let receivedBytes = 0;
	let text = "";
	const abortRead = () => void reader.cancel(signal?.reason).catch(() => {});
	signal?.addEventListener("abort", abortRead, { once: true });
	try {
		while (true) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			receivedBytes += value.byteLength;
			if (receivedBytes > MAX_OPENAPI_SPEC_BYTES) {
				await reader.cancel();
				throw new Error(
					`OpenAPI spec exceeded ${MAX_OPENAPI_SPEC_BYTES} bytes while downloading. Publish a service-specific or pre-filtered spec before enabling scheduled sync.`,
				);
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		signal?.removeEventListener("abort", abortRead);
	}
	text += decoder.decode();
	const contentType = response.headers.get("content-type") ?? "";
	if (
		contentType.includes("json") ||
		response.url.endsWith(".json") ||
		text.trimStart().startsWith("{")
	) {
		return JSON.parse(text);
	}
	return parseYaml(text);
}

async function fetchOpenApiSpec(
	specUrl: string,
	timeoutMs = OPENAPI_SPEC_FETCH_TIMEOUT_MS,
): Promise<unknown> {
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		const response = await fetch(specUrl, { signal });
		if (!response.ok) {
			throw new Error(
				`OpenAPI spec fetch failed for ${specUrl}: HTTP ${response.status}`,
			);
		}
		return await parseOpenApiSpecResponse(response, signal);
	} catch (error) {
		if (signal.aborted) {
			throw new Error(
				`OpenAPI spec fetch failed for ${specUrl}: timed out after ${timeoutMs}ms`,
			);
		}
		throw error;
	}
}

/** @internal */
export const openApiToolImportTestInternals = {
	fetchOpenApiSpec,
	annotationsForMethod,
	writeCapabilityForMethod,
	parseOpenApiSpecResponse,
	MAX_OPENAPI_SPEC_BYTES,
};

export async function executeOpenApiToolImport(
	db: DbClient,
	input: OpenApiImportInput,
): Promise<OpenApiImportResult> {
	const { appMetadata, resolved } = await resolveImportInput(db, input);

	let spec: unknown = resolved.spec;
	if (!spec && resolved.specUrl) {
		const specUrls = [
			resolved.specUrl,
			...(resolved.supplementalSpecUrls ?? []),
		];
		const parsedSpecs: JsonObject[] = [];
		for (const specUrl of specUrls) {
			const parsed = await fetchOpenApiSpec(specUrl);
			if (!isRecord(parsed)) {
				throw new Error(`OpenAPI spec must be a JSON object: ${specUrl}`);
			}
			parsedSpecs.push(parsed);
		}
		spec = mergeOpenApiSpecs(parsedSpecs);
	}
	if (!isRecord(spec)) throw new Error("OpenAPI spec must be a JSON object");

	const include = resolved.includeOperationIds
		? new Set(resolved.includeOperationIds)
		: null;
	const includePathPrefixes = resolved.includePathPrefixes ?? [];
	const excludePathPrefixes = resolved.excludePathPrefixes ?? [];
	const stripPathPrefixes = resolved.stripPathPrefixes ?? [];
	const dryRun = resolved.dryRun ?? true;
	const replaceExisting = resolved.replaceExisting !== false;
	const items: OpenApiImportResult["items"] = [];
	const existingTools = await getToolsByAppId(db, resolved.appId);
	const existingByToolId = new Map(
		existingTools.map((tool) => [tool.toolId, tool]),
	);
	const existingByEndpoint = new Map(
		existingTools
			.map((tool) => {
				const config =
					tool.config && typeof tool.config === "object"
						? (tool.config as Record<string, unknown>)
						: null;
				const method =
					typeof config?.method === "string" ? config.method : null;
				const endpoint =
					typeof config?.endpoint === "string" ? config.endpoint : null;
				return method && endpoint
					? ([endpointKey(method, endpoint), tool] as const)
					: null;
			})
			.filter(
				(entry): entry is readonly [string, (typeof existingTools)[number]] =>
					Boolean(entry),
			),
	);
	const normalizedBaseUrl = resolved.baseUrl.replace(/\/+$/, "");
	let planned = 0;
	let created = 0;
	let updated = 0;
	let inSync = 0;
	let deleted = 0;
	let skipped = 0;
	let failed = 0;
	const generatedToolIds = new Set<string>();
	const reviewBatchId = crypto.randomUUID();

	for (const entry of operations(spec)) {
		const operationId =
			typeof entry.operation.operationId === "string"
				? entry.operation.operationId
				: null;
		if (include && (!operationId || !include.has(operationId))) continue;
		if (
			includePathPrefixes.length > 0 &&
			!includePathPrefixes.some((prefix) =>
				matchesPathPrefix(entry.path, prefix),
			)
		) {
			continue;
		}
		if (
			excludePathPrefixes.some((prefix) =>
				matchesPathPrefix(entry.path, prefix),
			)
		) {
			continue;
		}

		const generatedPath = generatedOpenApiPath(
			entry.path,
			stripPathPrefixes,
			resolved.pathReplacements,
		);
		const removedPathParams = removedPathParameterNames(
			entry.path,
			generatedPath,
		);
		const generatedToolId = operationId
			? normalizeToolId(operationId)
			: pathToToolName(entry.method, generatedPath);
		const endpoint = toEndpoint(generatedPath);
		const existing =
			existingByToolId.get(generatedToolId) ??
			existingByEndpoint.get(endpointKey(entry.method, endpoint));
		const toolId = existing?.toolId ?? generatedToolId;
		generatedToolIds.add(toolId);
		planned++;
		if (resolved.limit && planned > resolved.limit) {
			planned--;
			skipped++;
			items.push({
				toolId,
				operationId,
				method: entry.method,
				path: entry.path,
				status: "skipped",
				message: "Limit reached",
			});
			continue;
		}

		try {
			const authRequired = operationRequiresAuth(
				spec,
				entry.operation,
				Boolean(resolved.connectionProviderId),
			);
			const omittedCredentialHeaders =
				resolved.connectionProviderId && authRequired
					? providerManagedCredentialHeaderNames(
							spec,
							entry.pathItem,
							entry.operation,
							resolved.authHeader ?? "Authorization",
						)
					: undefined;
			const omittedInputParameters = new Set([
				...(omittedCredentialHeaders ?? []),
				...removedPathParams,
			]);
			const inputSchema = inputSchemaForOperation(
				spec,
				entry.pathItem,
				entry.operation,
				{
					omitParameterNames: omittedInputParameters,
				},
			);
			const headerParams = parameterNamesByLocation(
				spec,
				entry.pathItem,
				entry.operation,
				"header",
				{
					omitParameterNames: omittedCredentialHeaders,
				},
			);
			const queryParams = parameterNamesByLocation(
				spec,
				entry.pathItem,
				entry.operation,
				"query",
			);
			const runtimeOnlyParams = runtimeOnlyParameterNames(entry.operation);
			const arrayFormats = queryArrayFormats(
				spec,
				entry.pathItem,
				entry.operation,
			);
			const bodyInfo = requestBodyInfo(spec, entry.operation);
			const response = responseInfo(spec, entry.operation);
			const responseContentType = response?.contentType ?? null;
			const outputSchema =
				responseContentType && !isJsonContentType(responseContentType)
					? binaryResponseOutputSchema()
					: structuredOutputSchema(response?.schema ?? null);
			const requestContentType = toolRequestContentType(bodyInfo?.contentType);
			const requestBodyParam = requestBodyParamForSchema(bodyInfo?.schema);
			const fileParams =
				requestContentType === "multipart/form-data"
					? collectTopLevelFileParams(normalizeOpenApiSchema(bodyInfo?.schema))
					: [];
			const widgetDefaults = widgetDefaultsForTool(
				resolved,
				toolId,
				operationId,
			);
			const defaultWidget = defaultOpenApiWidgetForOutput(
				toolId,
				outputSchema,
				widgetDefaults,
			);
			const authConfig: Partial<Pick<ToolConfig, "auth">> =
				resolved.connectionProviderId && authRequired
					? {
							auth: {
								type: "connection" as const,
								connectionId: resolved.connectionProviderId,
								scope: resolved.connectionScope ?? "tenant",
								credentialScope: resolved.connectionScope ?? "tenant",
								...(resolved.connectionScope === "hybrid"
									? { credentialPreference: "user-first" as const }
									: {}),
								...(resolved.authScopes?.length
									? { scopes: resolved.authScopes }
									: {}),
								...(resolved.authHeader ? { header: resolved.authHeader } : {}),
								...(resolved.authTemplate
									? { template: resolved.authTemplate }
									: {}),
								...(resolved.authEncoding
									? { encoding: resolved.authEncoding }
									: {}),
							},
						}
					: {};
			const config: ToolConfig & Record<string, unknown> = {
				transport: "external",
				method: entry.method,
				baseUrl: normalizedBaseUrl,
				endpoint,
				responsePath: undefined,
				...(requestContentType && requestContentType !== "application/json"
					? { requestContentType }
					: {}),
				...(responseContentType && !isJsonContentType(responseContentType)
					? { responseMode: "base64" as const }
					: {}),
				...(fileParams.length > 0 ? { fileParams } : {}),
				...(requestBodyParam ? { requestBodyParam } : {}),
				...(headerParams.length > 0 ? { headerParams } : {}),
				...(queryParams.length > 0 ? { queryParams } : {}),
				...(Object.keys(arrayFormats).length > 0
					? { queryArrayFormats: arrayFormats }
					: {}),
				...(runtimeOnlyParams.length > 0 ? { runtimeOnlyParams } : {}),
				...(resolved.namespace
					? { _aggregateNamespace: resolved.namespace }
					: {}),
				...(resolved.staticHeaders
					? { staticHeaders: resolved.staticHeaders }
					: {}),
				...defaultWidget?.config,
				...authConfig,
			};
			const sourceConfig = withoutUndefined(config) as ToolConfig &
				Record<string, unknown>;
			const normalizedConfig = mergeOpenApiConfigOverlay(
				sourceConfig,
				existing?.config,
				{ preserveWidgetProjection: !widgetDefaults },
			);
			const widgetKey =
				isRecord(normalizedConfig.layoutSpec) ||
				typeof normalizedConfig.layoutSpec === "string"
					? "render"
					: (defaultWidget?.widgetKey ?? null);
			const annotations = annotationsForMethod(entry.method);
			// The HTTP method is only the default. A class an owner declared on
			// the row is kept, because a POST can read and a PUT can delete.
			const declaredClass = existing ? declaredToolClass(existing) : null;
			const writeCapability =
				declaredClass?.writeCapability ??
				writeCapabilityForMethod(entry.method);
			const description = operationDescription(entry.operation);
			const schemaSourceRef = `${resolved.specUrl ?? "inline"}#${entry.method} ${entry.path}`;
			const schemaSourceHash = await sha256Hex(
				stableStringify({
					operation: entry.operation,
					inputSchema,
					outputSchema,
					config: sourceConfig,
					annotations,
					writeCapability,
					authRequired,
					visibility: authRequired ? "private" : "public",
					fileParams,
				}),
			);
			const storedFieldsMatch = existing
				? jsonEqual(existing.inputSchema, inputSchema) &&
					jsonEqual(existing.outputSchema, outputSchema) &&
					jsonEqual(existing.config, normalizedConfig) &&
					jsonEqual(existing.annotations, annotations) &&
					existing.writeCapability === writeCapability &&
					jsonEqual(
						existing.fileParams ?? null,
						fileParams.length > 0 ? fileParams : null,
					)
				: false;
			const importStatus = existing
				? existing.schemaSource === "openapi" &&
					existing.schemaSourceHash === schemaSourceHash &&
					storedFieldsMatch
					? "inSync"
					: dryRun
						? "wouldUpdate"
						: "updated"
				: dryRun
					? "wouldCreate"
					: "created";
			const reviewDiff: ToolReviewDiff = {
				source: "openapi",
				before: existing
					? {
							description: existing.description,
							inputSchema: existing.inputSchema,
							outputSchema: existing.outputSchema,
							schemaSourceHash: existing.schemaSourceHash,
						}
					: null,
				after: {
					description,
					inputSchema,
					outputSchema,
					schemaSourceHash,
				},
			};

			if (importStatus === "inSync") {
				inSync++;
				items.push({
					toolId,
					operationId,
					method: entry.method,
					path: entry.path,
					status: importStatus,
				});
				continue;
			}

			if (!dryRun) {
				await upsertTool(db, {
					appId: resolved.appId,
					toolId,
					toolTypeId: "external",
					title: titleFromName(toolId),
					description,
					inputSchema,
					outputSchema,
					config: toJsonRecord(normalizedConfig),
					widgetKey,
					authRequired,
					visibility: authRequired ? "private" : "public",
					annotations,
					writeCapability,
					meta: declaredClass
						? existing?.meta
						: {
								"com.tedix/policy": {
									riskTier:
										writeCapability === "read"
											? "read"
											: "external_side_effect",
									blastRadius:
										writeCapability === "read" ? "none" : "external_system",
								},
							},
					fileParams: fileParams.length > 0 ? fileParams : null,
					schemaDialect: "json-schema-2020-12",
					schemaSource: "openapi",
					schemaSourceRef,
					schemaSourceHash,
					schemaSyncedAt: new Date().toISOString(),
					enabled: true,
					reviewState: "pending",
					reviewDiff,
					reviewBatchId,
					sortOrder: 0,
				});
				if (importStatus === "created") created++;
				else updated++;
			}

			items.push({
				toolId,
				operationId,
				method: entry.method,
				path: entry.path,
				status: importStatus,
			});
		} catch (error) {
			failed++;
			items.push({
				toolId,
				operationId,
				method: entry.method,
				path: entry.path,
				status: "failed",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	if (replaceExisting) {
		for (const tool of existingTools) {
			const config =
				tool.config && typeof tool.config === "object"
					? (tool.config as Record<string, unknown>)
					: null;
			if (config?.transport !== "external") continue;
			if (generatedToolIds.has(tool.toolId)) continue;
			if (!dryRun) {
				await deleteTool(db, tool.id);
				deleted++;
			}
			items.push({
				toolId: tool.toolId,
				operationId: null,
				method: String(config.method ?? "GET"),
				path: String(config.endpoint ?? ""),
				status: dryRun ? "wouldDelete" : "deleted",
				message:
					"Existing external tool not present in generated OpenAPI import",
			});
		}
	}

	const result = {
		appId: resolved.appId,
		dryRun,
		totalOperations: operations(spec).length,
		planned,
		created,
		updated,
		inSync,
		deleted,
		skipped,
		failed,
		items,
	};

	if (!dryRun) {
		await persistOpenApiSyncConfig(db, resolved, appMetadata, result);
	}

	// A removed tool strands every published profile that still admits it, so
	// the profiles are reconciled here rather than left to fail one session at a
	// time. This never fails the import: the tool catalogue is the source of
	// truth and has already been written, so a reconciliation problem is
	// reported alongside the result instead of rolling back a correct sync.
	let profileReconciliations: PortableWebMcpReconciliation[] | undefined;
	if (!dryRun && deleted > 0) {
		const app = await getAppById(db, resolved.appId);
		if (app?.organizationId) {
			try {
				profileReconciliations = await reconcilePublishedWebMcpProfiles(db, {
					providerOrganizationId: app.organizationId,
					providerAppId: resolved.appId,
					reason: `OpenAPI import removed ${deleted} tool(s) from ${app.slug}`,
					publishedBy: "system:openapi-import",
				});
			} catch (error) {
				console.error("Portable WebMCP profile reconciliation failed", {
					appId: resolved.appId,
					exception: safeExceptionTopology(error),
				});
			}
		}
	}

	return profileReconciliations
		? { ...result, profileReconciliations }
		: result;
}

export async function previewOpenApiToolImport(
	db: DbClient,
	input: OpenApiImportInput,
): Promise<OpenApiImportResult> {
	return executeOpenApiToolImport(db, { ...input, dryRun: true });
}
