import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import { deriveToolWriteCapability } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { DbClient } from "@tedix/db/client";
import { getAppById, updateApp } from "@tedix/db/queries/app-records";
import {
	deleteTool,
	getToolsByAppId,
	upsertTool,
} from "@tedix/db/queries/tools/app-tools";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { toJsonRecord } from "@tedix/db/utils/json";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	collectOperations,
	discoveryUrlFor,
	fetchDiscoveryDocument,
	type GoogleDiscoveryServiceConfig,
} from "./google-discovery-document";
import {
	normalizeToolId,
	projectDiscoveryTool,
} from "./google-discovery-tool-projection";

type JsonObject = Record<string, unknown>;

export interface GoogleDiscoveryImportInput {
	appId: string;
	services?: GoogleDiscoveryServiceConfig[];
	connectionProviderId?: string;
	connectionScope?: "tenant" | "user" | "hybrid";
	includeMethodIds?: string[];
	excludeMethodIds?: string[];
	replaceExisting?: boolean;
	dryRun?: boolean;
	limit?: number;
}

export interface GoogleDiscoveryImportResult {
	appId: string;
	dryRun: boolean;
	totalOperations: number;
	planned: number;
	created: number;
	updated: number;
	deleted: number;
	inSync: number;
	skipped: number;
	failed: number;
	items: Array<{
		toolId: string;
		methodId: string;
		service: string;
		method: string;
		path: string;
		status:
			| "created"
			| "updated"
			| "inSync"
			| "wouldCreate"
			| "wouldUpdate"
			| "deleted"
			| "skipped"
			| "failed";
		message?: string;
	}>;
}

const DEFAULT_GOOGLE_SERVICES: GoogleDiscoveryServiceConfig[] = [
	{ name: "gmail", version: "v1" },
	{ name: "drive", version: "v3" },
	{ name: "calendar", version: "v3" },
	{ name: "docs", version: "v1" },
	{ name: "sheets", version: "v4" },
	{ name: "slides", version: "v1" },
	{ name: "tasks", version: "v1" },
];

function requireGoogleConnectionProviderId(value: string | undefined): string {
	if (value) return value;
	throw new Error(
		"Google Discovery import requires an explicit product-scoped Google connectionProviderId such as google-analytics, google-gmail, google-calendar, google-drive, or google-chat.",
	);
}

function jsonEqual(a: unknown, b: unknown): boolean {
	return stableStringify(a ?? null) === stableStringify(b ?? null);
}

function readStoredSyncConfig(
	metadata: unknown,
): Partial<GoogleDiscoveryImportInput> {
	if (!isRecord(metadata)) return {};
	const mcpConfig = isRecord(metadata.mcpConfig) ? metadata.mcpConfig : {};
	return isRecord(mcpConfig.googleDiscoverySync)
		? (mcpConfig.googleDiscoverySync as Partial<GoogleDiscoveryImportInput>)
		: {};
}

function buildSyncMetadata(
	appMetadata: JsonObject,
	input: GoogleDiscoveryImportInput,
	result: Omit<GoogleDiscoveryImportResult, "items">,
	syncedAt = new Date().toISOString(),
): AppMetadata {
	const mcpConfig = isRecord(appMetadata.mcpConfig)
		? appMetadata.mcpConfig
		: {};
	return {
		...appMetadata,
		mcpConfig: {
			...mcpConfig,
			googleDiscoverySync: {
				enabled: true,
				services: input.services ?? DEFAULT_GOOGLE_SERVICES,
				connectionProviderId: requireGoogleConnectionProviderId(
					input.connectionProviderId,
				),
				connectionScope: input.connectionScope ?? "user",
				includeMethodIds: input.includeMethodIds,
				excludeMethodIds: input.excludeMethodIds,
				replaceExisting: input.replaceExisting !== false,
				lastSyncedAt: syncedAt,
				lastResult: {
					totalOperations: result.totalOperations,
					planned: result.planned,
					created: result.created,
					updated: result.updated,
					deleted: result.deleted,
					inSync: result.inSync,
					failed: result.failed,
				},
			},
		},
	} as AppMetadata;
}

export async function runGoogleDiscoveryToolImport(
	db: DbClient,
	input: GoogleDiscoveryImportInput,
): Promise<GoogleDiscoveryImportResult> {
	const app = await getAppById(db, input.appId);
	if (!app) throw new Error(`App not found: ${input.appId}`);
	const appMetadata = isRecord(app.metadata) ? app.metadata : {};
	const stored = readStoredSyncConfig(appMetadata);
	const resolved: GoogleDiscoveryImportInput = {
		...stored,
		...input,
		services: input.services ?? stored.services ?? DEFAULT_GOOGLE_SERVICES,
		connectionProviderId: requireGoogleConnectionProviderId(
			input.connectionProviderId ?? stored.connectionProviderId,
		),
		connectionScope: input.connectionScope ?? stored.connectionScope ?? "user",
		replaceExisting: input.replaceExisting ?? stored.replaceExisting ?? true,
		dryRun: input.dryRun ?? true,
	};

	const include = resolved.includeMethodIds
		? new Set(resolved.includeMethodIds)
		: null;
	const exclude = new Set(resolved.excludeMethodIds ?? []);
	const dryRun = resolved.dryRun ?? true;
	const replaceExisting = resolved.replaceExisting !== false;
	const existingTools = await getToolsByAppId(db, resolved.appId);
	const existingByToolId = new Map(
		existingTools.map((tool) => [tool.toolId, tool]),
	);
	const generatedToolIds = new Set<string>();
	const items: GoogleDiscoveryImportResult["items"] = [];
	let totalOperations = 0;
	let planned = 0;
	let created = 0;
	let updated = 0;
	let deleted = 0;
	let inSync = 0;
	let skipped = 0;
	let failed = 0;

	for (const service of resolved.services ?? DEFAULT_GOOGLE_SERVICES) {
		const doc = await fetchDiscoveryDocument(service);
		for (const operation of collectOperations(doc, service)) {
			totalOperations++;
			if (include && !include.has(operation.methodId)) continue;
			if (exclude.has(operation.methodId)) continue;
			const toolId = normalizeToolId(operation.methodId);
			generatedToolIds.add(toolId);
			planned++;
			if (resolved.limit && planned > resolved.limit) {
				planned--;
				skipped++;
				items.push({
					toolId,
					methodId: operation.methodId,
					service: operation.service,
					method: operation.httpMethod,
					path: operation.path,
					status: "skipped",
					message: "Limit reached",
				});
				continue;
			}

			try {
				const { inputSchema, outputSchema, config } = projectDiscoveryTool(
					operation,
					{
						connectionProviderId: resolved.connectionProviderId!,
						connectionScope: resolved.connectionScope,
					},
				);
				const annotations = {
					readOnlyHint: operation.httpMethod === "GET",
					destructiveHint: operation.httpMethod === "DELETE",
				};
				// The HTTP method always speaks, so every generated row carries a
				// class: GET → read, DELETE → destructive, the rest → write. That
				// is only the default: a class an owner declared on the row is
				// kept, because a POST can read and a POST can send mail.
				const existing = existingByToolId.get(toolId);
				const declaredClass = existing ? declaredToolClass(existing) : null;
				const writeCapability =
					declaredClass?.writeCapability ??
					deriveToolWriteCapability(annotations);
				const schemaSourceRef = `${discoveryUrlFor(service)}#${operation.methodId}`;
				const schemaSourceHash = await sha256Hex(
					stableStringify({
						method: operation.method,
						inputSchema,
						outputSchema,
						config,
						annotations,
						writeCapability,
					}),
				);
				const matches =
					existing?.schemaSource === "google-discovery" &&
					existing.schemaSourceHash === schemaSourceHash &&
					jsonEqual(existing.inputSchema, inputSchema) &&
					jsonEqual(existing.outputSchema, outputSchema) &&
					jsonEqual(existing.config, config) &&
					jsonEqual(existing.annotations, annotations) &&
					existing.writeCapability === writeCapability;
				const status = existing
					? matches
						? "inSync"
						: dryRun
							? "wouldUpdate"
							: "updated"
					: dryRun
						? "wouldCreate"
						: "created";

				if (status === "inSync") {
					inSync++;
				} else if (!dryRun) {
					await upsertTool(db, {
						appId: resolved.appId,
						toolId,
						toolTypeId: "external",
						title: operation.methodId,
						description: operation.method.description ?? operation.methodId,
						inputSchema,
						outputSchema,
						config: toJsonRecord(config),
						authRequired: true,
						visibility: "private",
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
						schemaDialect: "json-schema-2020-12",
						schemaSource: "google-discovery",
						schemaSourceRef,
						schemaSourceHash,
						schemaSyncedAt: new Date().toISOString(),
						enabled: true,
						sortOrder: 0,
					});
					if (status === "created") created++;
					if (status === "updated") updated++;
				}

				items.push({
					toolId,
					methodId: operation.methodId,
					service: operation.service,
					method: operation.httpMethod,
					path: operation.path,
					status,
				});
			} catch (error) {
				failed++;
				items.push({
					toolId,
					methodId: operation.methodId,
					service: operation.service,
					method: operation.httpMethod,
					path: operation.path,
					status: "failed",
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	if (replaceExisting) {
		for (const tool of existingTools) {
			if (tool.schemaSource !== "google-discovery") continue;
			if (generatedToolIds.has(tool.toolId)) continue;
			if (!dryRun) {
				await deleteTool(db, tool.id);
				deleted++;
			}
			items.push({
				toolId: tool.toolId,
				methodId: tool.toolId,
				service: "google",
				method: "*",
				path: "*",
				status: dryRun ? "skipped" : "deleted",
			});
		}
	}

	const result: GoogleDiscoveryImportResult = {
		appId: resolved.appId,
		dryRun,
		totalOperations,
		planned,
		created,
		updated,
		deleted,
		inSync,
		skipped,
		failed,
		items,
	};

	if (!dryRun) {
		await updateApp(db, resolved.appId, {
			metadata: buildSyncMetadata(appMetadata, resolved, result),
		});
	}

	return result;
}

/** @internal */
export const googleDiscoveryToolImportTestInternals = {
	requireGoogleConnectionProviderId,
};
