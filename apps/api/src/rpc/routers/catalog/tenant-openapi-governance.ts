import type { CreateTenantOpenApiMcpAppInput } from "@tedix/api-contract/schemas/catalog-openapi";
import type { ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connections";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getCatalogAppBySlug } from "@tedix/db/queries/catalog/get-app";
import { getCatalogStoreListings } from "@tedix/db/queries/catalog/store-listings";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { sanitizeNamespace } from "./catalog-aggregate-apps";
import {
	type TenantOpenApiImportOverrides,
	tenantOpenApiConnectionProviderPlan,
} from "./tenant-openapi-install";

export function normalizeTenantOpenApiManifest(
	input: CreateTenantOpenApiMcpAppInput,
) {
	const appSlug = input.appSlug.toLowerCase();
	return {
		dryRun: input.dryRun ?? true,
		appSlug,
		catalogSlug: (input.catalogSlug ?? appSlug).toLowerCase(),
		namespace: input.prefix ?? input.namespace ?? sanitizeNamespace(appSlug),
	};
}

export function resolveTenantOpenApiAuth(
	context: BaseContext,
	input: CreateTenantOpenApiMcpAppInput,
	appSlug: string,
	tenantSuffix: string,
) {
	const connectionProviderPlan = tenantOpenApiConnectionProviderPlan(
		input,
		appSlug,
		tenantSuffix,
	);
	if (
		input.connectionProvider?.id &&
		connectionProviderPlan?.id === input.connectionProvider.id &&
		!isPlatformPrincipal(context)
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Specifying an explicit connection-provider id is restricted to platform administrators.",
		);
	}
	const providerCredentialProfile = connectionProviderPlan?.config
		.credentialProfile as ConnectionCredentialProfile | undefined;
	const effectiveConnectionProviderId =
		input.connectionProviderId ?? connectionProviderPlan?.id;
	const openApiInputOverrides: TenantOpenApiImportOverrides = {
		connectionProviderId: effectiveConnectionProviderId,
		authScopes: input.authScopes ?? providerCredentialProfile?.defaultScopes,
		authHeader: input.authHeader ?? providerCredentialProfile?.authHeader,
		authTemplate: input.authTemplate ?? providerCredentialProfile?.authTemplate,
		authEncoding: input.authEncoding ?? providerCredentialProfile?.authEncoding,
	};
	return {
		connectionProviderPlan,
		providerCredentialProfile,
		effectiveConnectionProviderId,
		openApiInputOverrides,
	};
}

export async function findReusableTenantOpenApiCatalogApp(
	context: BaseContext,
	orgId: string,
	catalogSlug: string,
) {
	const existingCatalog = await getCatalogAppBySlug(context.db, catalogSlug);
	if (existingCatalog && !isPlatformPrincipal(context)) {
		// The catalog is shared. A tenant can only reuse entries this flow
		// created for its own organization.
		const tenantSource = `tenant-openapi:${orgId}:`;
		const listings = await getCatalogStoreListings(
			context.db,
			existingCatalog.id,
		);
		if (
			listings.length === 0 ||
			listings.some(
				(listing) =>
					listing.source !== "tedi" ||
					!listing.sourceAppId.startsWith(tenantSource),
			)
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				`Catalog slug "${catalogSlug}" belongs to another catalog entry; choose a different catalogSlug`,
			);
		}
	}
	return existingCatalog;
}

export async function findReusableTenantOpenApiBaseApp(
	db: BaseContext["db"],
	orgId: string,
	appSlug: string,
	catalogAppId: string | undefined,
) {
	const existingSlugOwner = await getAppBySlugForOrg(db, appSlug, orgId);
	if (
		existingSlugOwner &&
		(existingSlugOwner.organizationId !== orgId ||
			existingSlugOwner.sourceAppId)
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			`App slug "${appSlug}" already exists`,
		);
	}
	if (
		existingSlugOwner?.catalogAppId &&
		catalogAppId !== undefined &&
		existingSlugOwner.catalogAppId !== catalogAppId
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			`App slug "${appSlug}" is already linked to another catalog app`,
		);
	}
	return existingSlugOwner;
}
