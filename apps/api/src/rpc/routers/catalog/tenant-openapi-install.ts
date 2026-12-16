import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connections";
import { type ConnectionProviderConfig } from "@tedix/auth/connection-providers";
import type {
	CreateTenantOpenApiMcpAppInput,
	OpenApiImportInput,
} from "@tedix/api-contract/schemas/catalog-openapi";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getTrustedMcpHostAppContext } from "../../mcp-host-context";
import { parse as parseYaml } from "yaml";
import { mcpConfigRecord, metadataRecord } from "./catalog-installability";

export function parseOpenApiSpecText(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed) {
		throw createError(ErrorCodes.BAD_REQUEST, "specText must not be empty");
	}
	try {
		return trimmed.startsWith("{") || trimmed.startsWith("[")
			? JSON.parse(trimmed)
			: parseYaml(trimmed);
	} catch (error) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Failed to parse OpenAPI specText: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function parseOpenApiSpecJson(text: string): OpenApiImportInput["spec"] {
	return JsonValueSchema.parse(parseOpenApiSpecText(text));
}

export function sanitizeConnectionProviderIdPart(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function generatedTenantOpenApiProviderId(input: {
	appSlug: string;
	tenantSuffix: string;
	type: "oauth" | "api_key";
}): string {
	const suffix = sanitizeConnectionProviderIdPart(input.tenantSuffix) || "org";
	const kind = input.type === "oauth" ? "oauth" : "key";
	const maxDescopeAppIdLength = 30;
	const suffixAndKind = input.type === "oauth" ? `-${suffix}-${kind}` : "-key";
	const appIdBudget = Math.max(1, maxDescopeAppIdLength - suffixAndKind.length);
	const appIdPart =
		sanitizeConnectionProviderIdPart(input.appSlug)
			.slice(0, appIdBudget)
			.replace(/[-_]+$/g, "") || "openapi";
	const providerId = `${appIdPart}${suffixAndKind}`;
	return (
		providerId.slice(0, maxDescopeAppIdLength).replace(/[-_]+$/g, "") ||
		`${kind}-provider`
	);
}

export type TenantOpenApiConnectionProviderPlan = {
	id: string;
	name: string;
	type: "oauth" | "api_key";
	config: ConnectionProviderConfig;
};

export function defaultTenantOpenApiCredentialProfile(input: {
	name: string;
	authHeader?: string;
	authTemplate?: string;
	authEncoding?: "base64";
	authScopes?: string[];
	type: "oauth" | "api_key";
	credentialProfile?: ConnectionCredentialProfile;
}): ConnectionCredentialProfile {
	const existing = input.credentialProfile ?? {};
	const authHeader = existing.authHeader ?? input.authHeader ?? "Authorization";
	const authTemplate =
		existing.authTemplate ?? input.authTemplate ?? "Bearer {token}";
	return {
		...(input.type === "api_key"
			? {
					inputFields: existing.inputFields ?? [
						{
							name: "apiKey",
							label: `${input.name} key`,
							type: "password" as const,
							required: true,
						},
					],
					tokenTemplate: existing.tokenTemplate ?? "{apiKey}",
				}
			: {}),
		...existing,
		authHeader,
		authTemplate,
		authEncoding: existing.authEncoding ?? input.authEncoding,
		defaultScopes:
			existing.defaultScopes ??
			(input.authScopes?.length ? input.authScopes : undefined),
		helpText:
			existing.helpText ??
			`Store a tenant-scoped credential for generated ${input.name} OpenAPI tools.`,
	};
}

export function tenantOpenApiConnectionProviderPlan(
	input: CreateTenantOpenApiMcpAppInput,
	appSlug: string,
	tenantSuffix: string,
): TenantOpenApiConnectionProviderPlan | null {
	if (input.connectionProviderId) return null;
	const shouldProvision =
		Boolean(input.connectionProvider) ||
		Boolean(input.authHeader) ||
		Boolean(input.authTemplate) ||
		Boolean(input.authScopes?.length);
	if (!shouldProvision) return null;
	const provider = input.connectionProvider;
	// Dynamic Client Registration needs a recorded exception, which only
	// connections.createProvider takes.
	if (provider?.useDcr === true)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Dynamic Client Registration needs a recorded exception: create the provider with connections.createProvider and dcrException, then pass its id as connectionProviderId.",
		);
	const type = provider?.type ?? "api_key";
	const id =
		provider?.id ??
		generatedTenantOpenApiProviderId({
			appSlug,
			tenantSuffix,
			type,
		});
	const name = provider?.name ?? `${input.name} Credentials`;
	const credentialProfile = defaultTenantOpenApiCredentialProfile({
		name: input.name,
		authHeader: input.authHeader,
		authTemplate: input.authTemplate,
		authEncoding: input.authEncoding,
		authScopes: input.authScopes,
		type,
		credentialProfile: provider?.credentialProfile,
	});
	return {
		id,
		name,
		type,
		config: {
			name,
			type,
			description:
				provider?.description ??
				`Credentials for the ${input.name} tenant-owned OpenAPI app.`,
			logo: provider?.logo ?? input.logoUrl,
			clientId: provider?.clientId,
			clientSecret: provider?.clientSecret,
			authorizationUrl: provider?.authorizationUrl,
			authorizationUrlParams: provider?.authorizationUrlParams,
			tokenUrl: provider?.tokenUrl,
			tokenUrlParams: provider?.tokenUrlParams,
			revocationUrl: provider?.revocationUrl,
			discoveryUrl: provider?.discoveryUrl,
			pkce: provider?.pkce,
			defaultScopes:
				provider?.defaultScopes ??
				credentialProfile.defaultScopes ??
				input.authScopes,
			defaultRedirectUrl: provider?.defaultRedirectUrl,
			callbackDomain: provider?.callbackDomain,
			accessType: provider?.accessType,
			prompt: provider?.prompt,
			useDcr: provider?.useDcr,
			dcrUrl: provider?.dcrUrl,
			credentialProfile,
		},
	};
}

export type TenantOpenApiImportOverrides = Partial<
	Pick<
		OpenApiImportInput,
		| "connectionProviderId"
		| "authHeader"
		| "authTemplate"
		| "authEncoding"
		| "authScopes"
	>
>;

export async function resolveTenantMcpTargetAggregator(
	context: BaseContext,
	targetAggregatorSlug: string,
) {
	const {
		appId: hostAppId,
		appOrgId: hostAppOrgId,
		appSlug: hostAppSlug,
	} = getTrustedMcpHostAppContext(context);
	const orgId = hostAppOrgId ?? context.organizationId;
	if (!orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Organization context required to create a tenant OpenAPI MCP app",
		);
	}
	const targetAggregator = await getAppBySlugForOrg(
		context.db,
		targetAggregatorSlug,
		orgId,
	);
	if (!targetAggregator) {
		throw createError(ErrorCodes.NOT_FOUND, "Target aggregator app not found");
	}
	if (
		hostAppId &&
		targetAggregator.id !== hostAppId &&
		targetAggregator.slug !== hostAppSlug
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Target aggregator must be the MCP host app",
		);
	}
	if (targetAggregator.organizationId !== orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Target aggregator must belong to the caller's organization",
		);
	}
	return {
		orgId,
		targetAggregator,
	};
}

export function openApiSyncMetadataFromInput(
	input: OpenApiImportInput,
	existingMetadata: unknown,
	credentialProfile?: ConnectionCredentialProfile,
): Record<string, unknown> {
	const metadata = metadataRecord(existingMetadata);
	const mcpConfig = mcpConfigRecord(metadata);
	const nextMcpConfig = {
		...mcpConfig,
	};
	delete nextMcpConfig.connectionLabel;
	return {
		...metadata,
		mcpConfig: {
			...nextMcpConfig,
			authMode:
				typeof nextMcpConfig.authMode === "string"
					? nextMcpConfig.authMode
					: "authenticated",
			openApiSync: {
				enabled: true,
				spec: input.spec,
				specUrl: input.specUrl,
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
				widgetDefaults: input.widgetDefaults,
				widgetOverrides: input.widgetOverrides,
				replaceExisting: input.replaceExisting !== false,
				...(credentialProfile
					? {
							credentialProfile,
						}
					: {}),
			},
			...(input.connectionProviderId && credentialProfile
				? {
						credentialProfile,
					}
				: {}),
		},
	};
}

export function tenantOpenApiImportInput(
	input: CreateTenantOpenApiMcpAppInput,
	appId: string,
	namespace: string,
	overrides: TenantOpenApiImportOverrides = {},
): OpenApiImportInput {
	const specFromText =
		input.specText ?? (typeof input.spec === "string" ? input.spec : undefined);
	const spec = specFromText ? parseOpenApiSpecJson(specFromText) : input.spec;
	const credentialProfile =
		input.connectionProvider?.credentialProfile ?? undefined;
	return {
		appId,
		specUrl: input.specUrl,
		spec,
		baseUrl: input.baseUrl,
		namespace: input.namespace ?? input.prefix ?? namespace,
		connectionProviderId:
			overrides.connectionProviderId ?? input.connectionProviderId,
		connectionScope: input.connectionScope ?? "tenant",
		authScopes:
			overrides.authScopes ??
			input.authScopes ??
			credentialProfile?.defaultScopes,
		authHeader:
			overrides.authHeader ?? input.authHeader ?? credentialProfile?.authHeader,
		authTemplate:
			overrides.authTemplate ??
			input.authTemplate ??
			credentialProfile?.authTemplate,
		authEncoding:
			overrides.authEncoding ??
			input.authEncoding ??
			credentialProfile?.authEncoding,
		staticHeaders: input.staticHeaders,
		includeOperationIds: input.includeOperationIds,
		includePathPrefixes: input.includePathPrefixes,
		excludePathPrefixes: input.excludePathPrefixes,
		stripPathPrefixes: input.stripPathPrefixes,
		widgetDefaults: input.widgetDefaults,
		widgetOverrides: input.widgetOverrides,
		replaceExisting: input.replaceExisting,
		dryRun: false,
	};
}
