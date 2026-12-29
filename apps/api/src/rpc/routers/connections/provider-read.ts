import { resolveConnectionAccountPolicy } from "@tedix/api-contract/utils/connection-account-mode";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
	listConnectionProviderOwnershipAppIds,
	listConnectionProviderSettings,
} from "@tedix/db/queries/connection-providers";
import { readConnectionProviderVisibility } from "@tedix/db/queries/visible-connection-providers";
import { getDescopeManagement } from "../../../lib/descope-management";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { requireOrgId } from "../../org-scope";
import { userHoldsPermission } from "../../orpc-authorization";
import { auditOutboundAppRecord } from "./provider-audit";
import { loadShownProviderApps } from "./saved-provider-apps";
import { discoverOutboundAppMetadataForAudit } from "./provider-discovery";
import { collectReferencedProviders } from "./provider-references";
import {
	getUrlParam,
	inferOAuthRegistrationMode,
	inferOutboundConnectionType,
	resolveProviderLogoUrl,
	stringOrNull,
	urlParamsArray,
} from "./url-and-scopes";

/**
 * List the connection providers this organization can see: those of the app
 * gallery, its own, and those it already uses.
 *
 * Calls the Descope Management SDK loadAllApplications() to list
 * outbound apps configured for the project. Providers are configured
 * in the Descope console. `forDisplay` may answer from a list saved within
 * the last minutes; leave it out before acting on a provider. `everyProvider`
 * is for finding stored accounts: never return its list to a caller.
 */
export async function readConnectionProviders(
	context: BaseContext,
	options?: {
		forDisplay?: boolean;
		everyProvider?: boolean;
		references?: ReturnType<typeof collectReferencedProviders>;
		templates?: ReturnType<typeof listConnectionProviders>;
	},
) {
	const orgId = requireOrgId(context);
	const client = getDescopeManagement(context.env, true);
	const ownedAppsRead = listConnectionProviderOwnershipAppIds(
		context.db,
		orgId,
	);

	// Compute the set of provider IDs this org's apps actually reference,
	// and fetch every known provider template — both cheap to do in
	// parallel with the Descope outbound apps fetch below.
	try {
		const [
			response,
			referencedProviders,
			providers,
			settings,
			ownedAppIds,
			isVisible,
		] = await Promise.all([
			options?.forDisplay
				? loadShownProviderApps(context, ownedAppsRead)
				: client.management.outboundApplication.loadAllApplications(),
			options?.references ?? collectReferencedProviders(context.db, orgId),
			options?.templates ?? listConnectionProviders(context.db),
			listConnectionProviderSettings(context.db, orgId),
			ownedAppsRead,
			options?.everyProvider
				? () => true
				: readConnectionProviderVisibility(context.db, {
						organizationId: orgId,
						userId: context.user?.sub,
					}),
		]);
		const ownedApps = new Set(ownedAppIds);
		const managesProviders =
			context.authType === "user" &&
			userHoldsPermission(context, "integrations:manage");
		const { byDescopeAppId: providerMap } =
			buildConnectionProviderMaps(providers);
		const accountModeByProvider = new Map(
			settings.map((setting) => [setting.providerId, setting.accountMode]),
		);
		if (!response.ok || !response.data) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Connection providers could not be verified",
			);
		}
		// An unread reference would drop a provider that is in use.
		if (!options?.everyProvider && !referencedProviders.complete)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Connection providers could not be verified",
			);
		const apps = response.data.filter(
			({ id }) =>
				ownedApps.has(id) || referencedProviders.ids.has(id) || isVisible(id),
		);
		return {
			data: apps.map((app) => {
				// Don't trust Descope's `appType` field — every outbound app in the
				// project carries appType: "oauth" regardless of how it was created
				// (even pure API-key apps with no clientId,
				// no authorizationUrl, no tokenUrl have appType: "oauth"). Detect
				// real OAuth by the presence of OAuth-specific config instead.
				const a = app as typeof app & {
					useDcr?: boolean;
					dcrUrl?: string;
				};
				const isOAuth = !!(
					app.authorizationUrl ||
					app.discoveryUrl ||
					app.tokenUrl ||
					app.clientId ||
					a.useDcr
				);
				const connectionType = isOAuth
					? ("oauth" as const)
					: ("api_key" as const);
				const registrationMode = inferOAuthRegistrationMode(
					app,
					connectionType,
				);
				// OAuth keeps the provider template's user/tenant policy, whether the
				// grant settles through Descope or the native CIMD callback. For
				// custom API-key providers, an installed app can opt into a personal key.
				const allowsPersonalKey = referencedProviders.personalAccountReferences
					.get(app.id)
					?.has(null);
				const defaultScopes: ("tenant" | "user")[] =
					isOAuth || allowsPersonalKey ? ["tenant", "user"] : ["tenant"];
				const defaultRecommended: "tenant" | "user" = isOAuth
					? "user"
					: "tenant";
				const knownProvider = providerMap.get(app.id);
				const supportedScopes = knownProvider?.supportedScopes ?? defaultScopes;
				const recommendedScope =
					knownProvider?.recommendedScope ?? defaultRecommended;
				const credentialProfile =
					knownProvider?.credentialProfile ??
					referencedProviders.credentialProfiles.get(app.id);
				const availableScopes =
					(app.defaultScopes?.length
						? app.defaultScopes
						: credentialProfile?.defaultScopes) ?? [];
				const accountPolicy = resolveConnectionAccountPolicy(
					{ connectionType, registrationMode },
					accountModeByProvider.get(app.id),
				);
				const referencedByOrg = referencedProviders.ids.has(app.id);
				const ownedByOrg = ownedApps.has(app.id);
				const mcpServerUrl =
					managesProviders && (ownedByOrg || referencedByOrg)
						? getUrlParam(
								urlParamsArray(app.authorizationUrlParams),
								"resource",
							)
						: null;
				return {
					appId: app.id,
					name: app.name,
					description: app.description ?? null,
					enabled: true,
					availableScopes,
					logoUrl: resolveProviderLogoUrl({
						descopeLogo: app.logo,
						templateIcon: knownProvider?.icon,
					}),
					connectionType,
					registrationMode,
					tokenScope: recommendedScope,
					supportedScopes,
					recommendedScope,
					...accountPolicy,
					credentialProfile,
					referencedByOrg,
					ownedByOrg,
					...(mcpServerUrl ? { mcpServerUrl } : {}),
				};
			}),
		};
	} catch (error) {
		console.error("[Connections] Failed to list providers", {
			exception: safeExceptionTopology(error),
		});
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Connection providers could not be verified",
		);
	}
}

export async function readProviderSettingsAudit(
	context: BaseContext,
	input?: { checkDiscovery?: boolean; includeUnreferenced?: boolean },
) {
	const orgId = requireOrgId(context);
	const client = getDescopeManagement(context.env, true);
	const [appsResponse, referencedProviders, providers] = await Promise.all([
		client.management.outboundApplication.loadAllApplications(),
		collectReferencedProviders(context.db, orgId),
		listConnectionProviders(context.db),
	]);
	const { byDescopeAppId: providerMap } =
		buildConnectionProviderMaps(providers);
	if (!appsResponse.ok || !appsResponse.data) {
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Connection providers could not be verified",
		);
	}
	const checkDiscovery = input?.checkDiscovery ?? true;
	const includeUnreferenced = input?.includeUnreferenced ?? true;
	const audited = await Promise.all(
		appsResponse.data.map(async (rawApp) => {
			const app = rawApp;
			const appId = stringOrNull(app.id) ?? "";
			const providerTemplate = providerMap.get(appId);
			const referencedByOrg = referencedProviders.ids.has(appId);
			const isOAuth = inferOutboundConnectionType(app) === "oauth";
			const authResource = getUrlParam(
				urlParamsArray(app.authorizationUrlParams),
				"resource",
			);
			const tokenResource = getUrlParam(
				urlParamsArray(app.tokenUrlParams),
				"resource",
			);
			const templateResource = getUrlParam(
				providerTemplate?.oauthConfig?.authorizationUrlParams ?? [],
				"resource",
			);
			const resourceForDiscovery =
				authResource ?? tokenResource ?? templateResource;
			const discovery =
				checkDiscovery && isOAuth && resourceForDiscovery
					? await discoverOutboundAppMetadataForAudit(resourceForDiscovery)
					: null;
			return auditOutboundAppRecord({
				app,
				referencedByOrg,
				providerTemplate,
				discovery,
			});
		}),
	);
	const apps = includeUnreferenced
		? audited
		: audited.filter((app) => app.referencedByOrg);
	const issues = apps.flatMap((app) => app.issues);
	return {
		checkedAt: new Date().toISOString(),
		summary: {
			total: apps.length,
			oauth: apps.filter((app) => app.connectionType === "oauth").length,
			apiKey: apps.filter((app) => app.connectionType === "api_key").length,
			critical: issues.filter((issue) => issue.severity === "critical").length,
			warning: issues.filter((issue) => issue.severity === "warning").length,
			info: issues.filter((issue) => issue.severity === "info").length,
			ok: apps.filter((app) => app.issues.length === 0).length,
		},
		issues,
		apps,
	};
}
