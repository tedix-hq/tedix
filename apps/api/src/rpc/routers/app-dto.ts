import type { AppMetadata as ContractAppMetadata } from "@tedix/api-contract/schemas/app";
import type {
	getAppById,
	getAppByIdWithToolsForOrganization,
} from "@tedix/db/queries/app-records";
import type { AppMetadata } from "@tedix/db/schema/apps";

function normalizeNullableBoolean(value: unknown): boolean | null {
	if (value == null) return null;
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	return null;
}

type AppRecord = NonNullable<Awaited<ReturnType<typeof getAppById>>>;
type AppWithToolsResult = NonNullable<
	Awaited<ReturnType<typeof getAppByIdWithToolsForOrganization>>
>;
type AppToolRecord = AppWithToolsResult["tools"][number];

/** Existing tenant OpenAPI installs store their reviewable tools on this source. */
export function openApiToolSourceAppId(
	app: AppRecord,
	source: AppRecord | null | undefined,
): string | undefined {
	if (
		source &&
		source.id === app.sourceAppId &&
		source.organizationId === app.organizationId &&
		!source.sourceAppId &&
		app.catalogAppId &&
		source.catalogAppId === app.catalogAppId &&
		source.metadata?.mcpConfig?.openApiSync
	) {
		return source.id;
	}
}

export function toAppListItem(app: AppRecord, inheritedLogoUrl: string | null) {
	return {
		id: app.id,
		name: app.name,
		slug: app.slug,
		domain: app.primaryDomain,
		description: app.description,
		logoUrl: app.logoUrl,
		inheritedLogoUrl,
		// A base app defines a catalog entry; nobody added it from the catalog.
		catalogAppId: app.sourceAppId ? app.catalogAppId : null,
		visibility: app.visibility ?? "private",
		discoveryStatus: app.discoveryStatus,
		customMcpDomain: app.customMcpDomain,
		appStoreStatus: app.appStoreStatus,
		createdAt: app.createdAt,
		updatedAt: app.updatedAt,
	};
}

export function toAppDto(
	app: AppRecord,
	options?: {
		metadata?: ContractAppMetadata | AppMetadata | null;
	},
) {
	return {
		id: app.id,
		organizationId: app.organizationId,
		name: app.name,
		slug: app.slug,
		description: app.description,
		primaryDomain: app.primaryDomain,
		logoUrl: app.logoUrl,
		visibility: app.visibility ?? "private",
		discoveryStatus: app.discoveryStatus,
		customMcpDomain: app.customMcpDomain,
		openaiChallengeToken: app.openaiChallengeToken,
		openaiAppId: app.openaiAppId,
		appStoreStatus: app.appStoreStatus,
		metadata: options?.metadata ?? null,
		extractedAt: app.extractedAt,
		aiSearchSyncedAt: app.aiSearchSyncedAt,
		createdAt: app.createdAt,
		activeConfigVersionId: app.activeConfigVersionId ?? null,
		latestConfigVersion: app.latestConfigVersion,
		updatedAt: app.updatedAt,
	};
}

export function toAppToolDto(
	tool: AppToolRecord & { inputSchemaChars?: number },
) {
	return {
		id: tool.id,
		toolId: tool.toolId,
		toolTypeId: tool.toolTypeId,
		title: tool.title,
		description: tool.description,
		inputSchema: tool.inputSchema,
		inputSchemaChars: tool.inputSchemaChars,
		outputSchema: tool.outputSchema,
		adapterScope: tool.adapterScope,
		resultStrategy: tool.resultStrategy,
		outputTemplate: tool.outputTemplate,
		widgetKey: tool.widgetKey,
		widgetRoute: tool.widgetRoute,
		widgetAccessible: normalizeNullableBoolean(tool.widgetAccessible),
		authRequired: tool.authRequired ?? false,
		visibility: tool.visibility,
		icons: tool.icons,
		executionTaskSupport: tool.executionTaskSupport,
		annotations: tool.annotations,
		// apps/mcp folds this onto the wire annotations, so omitting it here would
		// leave every declared-but-unannotated tool UNDECLARED at the gates.
		writeCapability: tool.writeCapability,
		actionType: tool.actionType,
		meta: tool.meta,
		invocationStatus: tool.invocationStatus,
		fileParams: tool.fileParams,
		widgetDescription: tool.widgetDescription,
		widgetPrefersBorder: normalizeNullableBoolean(tool.widgetPrefersBorder),
		widgetDomain: tool.widgetDomain,
		config: tool.config,
		schemaDialect: tool.schemaDialect,
		schemaSource: tool.schemaSource,
		schemaSourceRef: tool.schemaSourceRef,
		schemaSourceHash: tool.schemaSourceHash,
		schemaSyncedAt: tool.schemaSyncedAt,
		sortOrder: tool.sortOrder,
		enabled: normalizeNullableBoolean(tool.enabled),
		createdAt: tool.createdAt,
		updatedAt: tool.updatedAt,
		toolCspDomains: normalizeToolCspDomains(tool.toolCspDomains),
	};
}

export function toCatalogMcpSurfaceDto<T extends { catalogAppId: string }>(
	row: T,
): Omit<T, "catalogAppId"> {
	const { catalogAppId: _catalogAppId, ...dto } = row;
	return dto;
}

type CspDomainType =
	| "connect"
	| "resource"
	| "img"
	| "script"
	| "style"
	| "frame"
	| "redirect";
const TOOL_CSP_DOMAIN_TYPES: Set<CspDomainType> = new Set([
	"connect",
	"resource",
	"img",
	"script",
	"style",
	"frame",
	"redirect",
] as const);

function normalizeToolCspDomains(
	domains:
		| Array<{
				toolId: string;
				domainType: string;
				domainUrl: string;
				active: boolean;
		  }>
		| null
		| undefined,
) {
	return (domains ?? []).map((d) => ({
		toolId: d.toolId,
		domainUrl: d.domainUrl,
		domainType: TOOL_CSP_DOMAIN_TYPES.has(d.domainType as CspDomainType)
			? (d.domainType as CspDomainType)
			: "connect",
		active: d.active,
	}));
}
