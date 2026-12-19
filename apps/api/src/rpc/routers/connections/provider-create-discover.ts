import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { type ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import { type CreateProviderFromMcpInput } from "@tedix/api-contract/schemas/connection-provider-config";
import { ORPCError } from "@orpc/server";
import { discoverMcpConnectionProvider } from "@tedix/auth/connection-discovery";
import {
	getCatalogAppById,
	getCatalogAppBySlug,
} from "@tedix/db/queries/catalog/get-app";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { requireProviderManagement } from "./provider-ownership";
import { enforceConnectionProviderIssuerPin } from "./policy-resolution";
import { resolveConnectionProviderTemplate } from "./provider-discovery";
import {
	isPrivateOrLoopbackUrl,
	renderableLogoUrl,
	slugFromName,
} from "./url-and-scopes";

export type DiscoveredMcpProvider = Awaited<
	ReturnType<typeof discoverMcpConnectionProvider>
>;

const PROVIDER_DESCRIPTION_MAX_LENGTH = 254;

function normalizeProviderDescription(
	description?: string | null,
): string | undefined {
	const normalized = description?.replace(/\s+/g, " ").trim();
	if (!normalized) return undefined;
	if (normalized.length <= PROVIDER_DESCRIPTION_MAX_LENGTH) {
		return normalized;
	}
	return `${normalized.slice(0, PROVIDER_DESCRIPTION_MAX_LENGTH - 3).trimEnd()}...`;
}

export async function resolveProviderCreateTarget(
	context: BaseContext,
	input: CreateProviderFromMcpInput,
) {
	const catalogApp = input.catalogAppId
		? await getCatalogAppById(context.db, input.catalogAppId)
		: input.catalogAppSlug
			? await getCatalogAppBySlug(context.db, input.catalogAppSlug)
			: null;
	if ((input.catalogAppId || input.catalogAppSlug) && !catalogApp) {
		throw createError(ErrorCodes.NOT_FOUND, "Catalog app not found");
	}
	const mcpEndpointUrl =
		input.mcpEndpointUrl ??
		catalogApp?.mcpEndpointNormalized ??
		catalogApp?.baseUrl ??
		null;
	if (!mcpEndpointUrl) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"mcpEndpointUrl is required when the catalog app has no MCP endpoint",
		);
	}
	if (isPrivateOrLoopbackUrl(mcpEndpointUrl)) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Private or loopback MCP URLs are not allowed",
		);
	}
	const name =
		input.name ??
		catalogApp?.name ??
		new URL(mcpEndpointUrl).hostname.replace(/^www\./, "");
	const platform = isPlatformPrincipal(context);
	const providerId =
		input.id ??
		(platform ? (catalogApp?.slug ?? slugFromName(name)) : crypto.randomUUID());
	if (!platform && input.id && !input.dryRun)
		await requireProviderManagement(context, providerId);
	const description = normalizeProviderDescription(
		input.description ?? catalogApp?.description,
	);
	const providerTemplate = await resolveConnectionProviderTemplate({
		db: context.db,
		providerId: input.id ?? catalogApp?.slug ?? slugFromName(name),
		baseProviderId: input.baseProviderId,
	});
	const logo =
		renderableLogoUrl(input.logo) ??
		renderableLogoUrl(providerTemplate?.icon) ??
		renderableLogoUrl(catalogApp?.logoUrl) ??
		undefined;
	const baseConfig = {
		name,
		...(description
			? {
					description,
				}
			: {}),
		...(logo
			? {
					logo,
				}
			: {}),
	};
	const catalogAuthTypes = new Set(catalogApp?.authTypes ?? []);
	const connectionType =
		input.connectionType === "oauth" || input.connectionType === "api_key"
			? input.connectionType
			: catalogAuthTypes.has("API_KEY") && !catalogAuthTypes.has("OAUTH")
				? "api_key"
				: (providerTemplate?.type ?? "oauth");
	const connectionScopes =
		input.connectionScopes ??
		input.defaultScopes ??
		providerTemplate?.credentialProfile?.defaultScopes;
	return {
		mcpEndpointUrl,
		name,
		providerId,
		description,
		providerTemplate,
		logo,
		baseConfig,
		connectionType,
		connectionScopes,
	};
}

export type ProviderCreateTarget = Awaited<
	ReturnType<typeof resolveProviderCreateTarget>
>;

export async function discoverOAuthProvider(
	context: BaseContext,
	input: CreateProviderFromMcpInput,
	target: ProviderCreateTarget,
) {
	const {
		mcpEndpointUrl,
		providerId,
		name,
		description,
		logo,
		connectionScopes,
	} = target;
	// Discovery talks to an untrusted upstream: its metadata can be missing,
	// unfetchable, or non-compliant (e.g. an RFC 8414 §3.3 issuer mismatch,
	// which `assertDiscoveredIssuerMatches` refuses on purpose). Those are
	// caller-actionable input problems, not server faults — surfacing them as
	// a bare 500 tells the operator nothing and hides the one line that
	// explains what to do (pin the endpoints explicitly via
	// `connections.createProvider`). Re-throw ORPCErrors untouched so real
	// internal failures keep their own status.
	let discovered: DiscoveredMcpProvider;
	try {
		discovered = await discoverMcpConnectionProvider({
			mcpEndpointUrl,
			id: providerId,
			name,
			description,
			logo,
			defaultScopes: connectionScopes,
			includeResourceParameter: input.includeResourceParameter ?? true,
		});
	} catch (error) {
		if (error instanceof ORPCError) throw error;
		const detail =
			error instanceof Error ? error.message : "unknown discovery failure";
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`OAuth discovery failed for ${mcpEndpointUrl}: ${detail} — ` +
				"if the upstream metadata is non-compliant but the server is trusted, " +
				"create the provider with explicit endpoints via connections.createProvider " +
				"(authorizationUrl, tokenUrl, useDcr + dcrUrl) instead of auto-discovery.",
		);
	}

	// ADR tedi-client-oauth-cimd phase 1a: issuer pinning. The first
	// successful discovery pinned the validated authorization-server issuer
	// on the provider row; a rescan/reconnect that resolves this provider to
	// a DIFFERENT issuer is refused fail-closed (authorization-server-binding
	// rule) instead of silently re-provisioning credentials against the new
	// AS. A provider without a pin (or without a row) is pinned on this
	// discovery's success.
	await enforceConnectionProviderIssuerPin({
		db: context.db,
		providerId,
		discoveredIssuer: discovered.discovery.authorizationServer,
	});
	return discovered;
}

export function buildOAuthOutputConfig(
	providerId: string,
	discovered: DiscoveredMcpProvider,
	oauthCredentialProfile: ConnectionCredentialProfile | undefined,
) {
	return {
		id: providerId,
		type: "oauth" as const,
		name: discovered.config.name,
		...(discovered.config.description
			? {
					description: discovered.config.description,
				}
			: {}),
		...(discovered.config.logo
			? {
					logo: discovered.config.logo,
				}
			: {}),
		...(discovered.config.clientId
			? {
					clientId: discovered.config.clientId,
				}
			: {}),
		...(discovered.config.clientSecret
			? {
					clientSecret: discovered.config.clientSecret,
				}
			: {}),
		...(discovered.config.authorizationUrl
			? {
					authorizationUrl: discovered.config.authorizationUrl,
				}
			: {}),
		...(discovered.config.authorizationUrlParams
			? {
					authorizationUrlParams: discovered.config.authorizationUrlParams,
				}
			: {}),
		...(discovered.config.tokenUrl
			? {
					tokenUrl: discovered.config.tokenUrl,
				}
			: {}),
		...(discovered.config.tokenUrlParams
			? {
					tokenUrlParams: discovered.config.tokenUrlParams,
				}
			: {}),
		...(discovered.config.revocationUrl
			? {
					revocationUrl: discovered.config.revocationUrl,
				}
			: {}),
		...(discovered.config.discoveryUrl
			? {
					discoveryUrl: discovered.config.discoveryUrl,
				}
			: {}),
		...(discovered.config.pkce !== undefined
			? {
					pkce: discovered.config.pkce,
				}
			: {}),
		...(discovered.config.defaultScopes
			? {
					defaultScopes: discovered.config.defaultScopes,
				}
			: {}),
		...(discovered.config.defaultRedirectUrl
			? {
					defaultRedirectUrl: discovered.config.defaultRedirectUrl,
				}
			: {}),
		...(discovered.config.callbackDomain
			? {
					callbackDomain: discovered.config.callbackDomain,
				}
			: {}),
		...(discovered.config.accessType
			? {
					accessType: discovered.config.accessType,
				}
			: {}),
		...(discovered.config.prompt
			? {
					prompt: discovered.config.prompt,
				}
			: {}),
		...(discovered.config.useDcr !== undefined
			? {
					useDcr: discovered.config.useDcr,
				}
			: {}),
		...(discovered.config.dcrUrl
			? {
					dcrUrl: discovered.config.dcrUrl,
				}
			: {}),
		...(oauthCredentialProfile
			? {
					credentialProfile: oauthCredentialProfile,
				}
			: {}),
	};
}
