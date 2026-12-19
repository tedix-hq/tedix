import { discoverMcpConnectionProvider } from "@tedix/auth/connection-discovery";
import { assertPinnedIssuerMatches } from "@tedix/auth/oauth-iss";
import type { TenantMcpBinding } from "@tedix/api-contract/schemas/tenant-mcp-binding";
import { readAppMcpConfig } from "@tedix/db/queries/catalog/tool-source-policy";
import {
	getConnectionProviderIssuerPin,
	getConnectionProviderOwnershipForOrganization,
} from "@tedix/db/queries/connection-providers";
import { validateUrl } from "@tedix/ssrf-guard";
import { getDescopeManagement } from "../../../lib/descope-management";
import {
	type BaseContext,
	createError,
	createUnavailableError,
	ErrorCodes,
} from "../../orpc";
import {
	inferOutboundConnectionType,
	urlParamsArray,
} from "../connections/url-and-scopes";

export async function verifyTenantMcpBinding(
	context: BaseContext,
	baseApp: { id: string; metadata?: unknown },
	organizationId: string,
	endpoint: string | undefined,
	providerId: string | undefined,
): Promise<TenantMcpBinding | undefined> {
	if (!readAppMcpConfig(baseApp).tenantMcpEndpointRequired) {
		if (endpoint)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This catalog base does not accept a tenant endpoint",
			);
		return undefined;
	}

	const url = endpoint ? URL.parse(endpoint) : null;
	if (
		!url ||
		validateUrl(url.href) ||
		url.username ||
		url.password ||
		url.hash ||
		!providerId
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A public HTTPS MCP endpoint and an organization-owned OAuth provider are required",
		);

	const [owner, issuer] = await Promise.all([
		getConnectionProviderOwnershipForOrganization(
			context.db,
			providerId,
			organizationId,
		),
		getConnectionProviderIssuerPin(context.db, providerId),
	]);
	if (!owner || !issuer?.pinnedIssuer)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The organization must own an MCP OAuth provider with a verified issuer",
		);

	const client = getDescopeManagement(context.env, true);
	const response =
		await client.management.outboundApplication.loadAllApplications();
	if (!response.ok)
		throw createUnavailableError(
			"descope_provider_lookup_failed",
			"OAuth providers could not be checked right now. Try again shortly.",
		);
	const provider = response.data?.find((app) => app.id === providerId) as
		| Record<string, unknown>
		| undefined;
	const matchesResource = (params: unknown) => {
		const resources = urlParamsArray(params).filter(
			(param) => param.key === "resource",
		);
		return (
			resources.length === 1 &&
			URL.parse(resources[0]?.value ?? "")?.href === url.href
		);
	};
	if (
		!provider ||
		inferOutboundConnectionType(provider) !== "oauth" ||
		!matchesResource(provider.authorizationUrlParams) ||
		!matchesResource(provider.tokenUrlParams)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The OAuth provider must be registered for this exact MCP resource",
		);

	try {
		const { discovery } = await discoverMcpConnectionProvider({
			mcpEndpointUrl: url.href,
			name: providerId,
		});
		if (
			!discovery.protectedResourceMetadataUrl ||
			discovery.resource !== url.href ||
			discovery.authorizationUrl !== provider.authorizationUrl ||
			discovery.tokenUrl !== provider.tokenUrl
		)
			throw new Error("OAuth resource or provider endpoints changed");
		assertPinnedIssuerMatches({
			providerId,
			pinnedIssuer: issuer.pinnedIssuer,
			discoveredIssuer: discovery.authorizationServer,
		});
	} catch {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Could not verify the MCP resource and its pinned OAuth issuer",
		);
	}
	return {
		sourceAppId: baseApp.id,
		organizationId,
		endpoint: url.href,
		providerId,
	};
}
