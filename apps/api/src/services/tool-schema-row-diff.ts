import type { ResolvedContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	zodToStructuredOutputJsonSchema,
	zodToToolInputJsonSchema,
} from "@tedix/api-contract/utils/tool-json-schema";
import type { AppTool } from "@tedix/db/schema";
import { hasObjectProperty } from "./tool-schema-building";
import { ORG_INJECT_ROUTERS } from "./tool-schema-overrides";
import {
	type JsonObject,
	sha256,
	type SyncColumn,
} from "./tool-schema-projection";

type SchemaColumn = "inputSchema" | "outputSchema";

function normalizeRowConfig(
	currentConfig: JsonObject,
	inputSchema: AppTool["inputSchema"],
	lookup: ResolvedContractEndpoint,
): JsonObject {
	const nextConfig = { ...currentConfig };
	if (
		hasObjectProperty(inputSchema, "tediId") &&
		nextConfig.allowExplicitTediId !== true
	) {
		nextConfig.allowExplicitTediId = true;
	}
	if (
		hasObjectProperty(inputSchema, "appId") &&
		nextConfig.allowExplicitAppId !== true
	) {
		nextConfig.allowExplicitAppId = true;
	}
	// Scope caller-org routes by allowlist so cross-org admin routes are not
	// rescoped. The path check excludes non-org routes on allowlisted routers.
	if (
		ORG_INJECT_ROUTERS.has(lookup.router) &&
		lookup.route?.path?.includes("{organizationId}/") &&
		nextConfig.injectOrganizationId !== true
	) {
		nextConfig.injectOrganizationId = true;
	}
	return nextConfig;
}

export async function diffToolSchemaRow(
	tool: AppTool,
	endpoint: string,
	lookup: ResolvedContractEndpoint,
	columns: readonly SchemaColumn[],
) {
	const patch: Partial<Pick<AppTool, SchemaColumn>> = {};
	let nextInputSchema: AppTool["inputSchema"] | null = null;
	const changed: SyncColumn[] = [];
	const conversionFailures: string[] = [];

	for (const column of columns) {
		const zodSchema =
			column === "inputSchema" ? lookup.inputSchema : lookup.outputSchema;
		if (column === "outputSchema" && !zodSchema) continue;

		let nextSchema: AppTool["inputSchema"] | AppTool["outputSchema"];
		try {
			nextSchema =
				column === "inputSchema"
					? zodToToolInputJsonSchema(zodSchema)
					: zodToStructuredOutputJsonSchema(zodSchema);
		} catch (error) {
			conversionFailures.push(`${column}: ${(error as Error).message}`);
			continue;
		}
		if (!nextSchema) continue;
		if (column === "inputSchema") {
			nextInputSchema = nextSchema as AppTool["inputSchema"];
		}

		if (stableStringify(tool[column]) !== stableStringify(nextSchema)) {
			if (column === "inputSchema") {
				patch.inputSchema = nextSchema as AppTool["inputSchema"];
			} else {
				patch.outputSchema = nextSchema as AppTool["outputSchema"];
			}
			changed.push(column);
		}
	}
	// Never certify stale provenance using a schema we could not regenerate.
	if (conversionFailures.length > 0) {
		return { ok: false as const, message: conversionFailures.join("; ") };
	}

	const currentConfig = (tool.config ?? {}) as JsonObject;
	const nextConfig = normalizeRowConfig(
		currentConfig,
		nextInputSchema ?? tool.inputSchema,
		lookup,
	);
	const configChanged =
		stableStringify(currentConfig) !== stableStringify(nextConfig);
	if (configChanged) changed.push("config");

	// Configuration-only updates also change the projection described by the hash.
	const schemaSourceHash = await sha256({
		endpoint,
		inputSchema: patch.inputSchema ?? tool.inputSchema,
		outputSchema: patch.outputSchema ?? tool.outputSchema,
		config: configChanged ? nextConfig : currentConfig,
	});
	const syncedAt = Date.parse(tool.schemaSyncedAt ?? "");
	const updatedAt = Date.parse(tool.updatedAt ?? "");
	const provenanceMatches =
		tool.schemaDialect === "json-schema-2020-12" &&
		tool.schemaSource === "orpc" &&
		tool.schemaSourceRef === endpoint &&
		tool.schemaSourceHash === schemaSourceHash;
	const provenanceStale =
		!provenanceMatches ||
		!Number.isFinite(syncedAt) ||
		!Number.isFinite(updatedAt) ||
		updatedAt > syncedAt;
	if (provenanceStale) changed.push("schemaSource");

	return {
		ok: true as const,
		changed,
		patch,
		config: configChanged ? nextConfig : undefined,
		schemaSourceHash,
		provenanceMatches,
		provenanceStale,
	};
}
