import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	getDescopeManagement,
	isLocalWithoutDescope,
} from "../../../lib/descope-management";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
	listConnectionProviderOwnershipAppIds,
	listConnectionProviderSettings,
	recordConnectionProviderRegistration,
	setConnectionProviderAccountMode,
} from "@tedix/db/queries/connection-providers";
import { requireOrgId } from "../../org-scope";
import { resolveConnectionAccountPolicy } from "@tedix/api-contract/utils/connection-account-mode";
import { authedOs } from "./policy-resolution";
import { auditOutboundAppRecord } from "./provider-audit";
import { requireDcrException } from "./provider-dcr";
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
 * List available connection providers for the organization.
 *
 * Calls the Descope Management SDK loadAllApplications() to list
 * outbound apps configured for the project. Providers are configured
 * in the Descope console.
 */
export async function readConnectionProviders(context: BaseContext) {
	const orgId = requireOrgId(context);
	const client = getDescopeManagement(context.env, true);

	// Compute the set of provider IDs this org's apps actually reference,
	// and fetch every known provider template — both cheap to do in
	// parallel with the Descope outbound apps fetch below.
	try {
		const [response, referencedProviders, providers, settings, ownedAppIds] =
			await Promise.all([
				client.management.outboundApplication.loadAllApplications(),
				collectReferencedProviders(context.db, orgId),
				listConnectionProviders(context.db),
				listConnectionProviderSettings(context.db, orgId),
				listConnectionProviderOwnershipAppIds(context.db, orgId),
			]);
		const ownedApps = new Set(ownedAppIds);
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
		const apps = response.data;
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
					app as unknown as Record<string, unknown>,
					connectionType,
				);
				// OAuth keeps the provider template's user/tenant policy, whether the
				// grant settles through Descope or the native CIMD callback; API keys
				// default to shared org secrets.
				const defaultScopes: ("tenant" | "user")[] = isOAuth
					? ["tenant", "user"]
					: ["tenant"];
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
					referencedByOrg: referencedProviders.ids.has(app.id),
					ownedByOrg: ownedApps.has(app.id),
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

export const listProviders = authedOs.listProviders
	.use(AUTHZ.appsRead)
	.handler(({ context }) => {
		if (isLocalWithoutDescope(context.env)) {
			requireOrgId(context);
			return { data: [] };
		}
		return readConnectionProviders(context);
	});

export const setProviderAccountMode = authedOs.setProviderAccountMode
	.use(AUTHZ.integrationAppsWrite)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(context);
		const provider = (await readConnectionProviders(context)).data.find(
			(item) => item.appId === input.appId,
		);
		if (!provider)
			throw createError(ErrorCodes.NOT_FOUND, "Connection provider not found");
		if (!provider.availableAccountModes.includes(input.accountMode))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Provider sign-in supports only one account per owner",
			);
		const previousAccountMode = provider.accountMode;
		await setConnectionProviderAccountMode(context.db, {
			organizationId,
			providerId: input.appId,
			accountMode: input.accountMode,
		});
		if (previousAccountMode !== input.accountMode) {
			const { actorId, actorType, actorMetadata } = auditActor(context);
			await emitAuditEvent(context.db, {
				organizationId,
				actorId,
				actorType,
				action: "connection.provider_account_mode_changed",
				resourceType: "connection_provider",
				resourceId: input.appId,
				metadata: {
					...actorMetadata,
					providerId: input.appId,
					previousAccountMode,
					accountMode: input.accountMode,
				},
			});
		}
		return { appId: input.appId, accountMode: input.accountMode };
	});

export const auditProviderSettings = authedOs.auditProviderSettings
	.use(AUTHZ.platformAdmin)
	.handler(
		async ({
			context,
			input,
		}: {
			context: BaseContext;
			input?: {
				checkDiscovery?: boolean;
				includeUnreferenced?: boolean;
			};
		}) => {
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
				return {
					checkedAt: new Date().toISOString(),
					summary: {
						total: 0,
						oauth: 0,
						apiKey: 0,
						critical: 0,
						warning: 0,
						info: 0,
						ok: 0,
					},
					issues: [],
					apps: [],
				};
			}
			const checkDiscovery = input?.checkDiscovery ?? true;
			const includeUnreferenced = input?.includeUnreferenced ?? true;
			const audited = await Promise.all(
				appsResponse.data.map(async (rawApp) => {
					const app = rawApp as unknown as Record<string, unknown>;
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
					critical: issues.filter((issue) => issue.severity === "critical")
						.length,
					warning: issues.filter((issue) => issue.severity === "warning")
						.length,
					info: issues.filter((issue) => issue.severity === "info").length,
					ok: apps.filter((app) => app.issues.length === 0).length,
				},
				issues,
				apps,
			};
		},
	);

/**
 * Backfill for providers provisioned before registration provenance was
 * recorded. The claimed provenance must match the live Descope app: a
 * Descope-managed DCR app is dcr_managed, the shared CIMD client is cimd,
 * and a stored static client is either pre_registered or dcr_direct (the
 * direct DCR fallback stores its client as static). A DCR provenance needs
 * a fresh exception under the same rules as provisioning.
 */
export const recordProviderRegistration = authedOs.recordProviderRegistration
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context, input }) => {
		const organizationId = requireOrgId(
			context,
			"the registration audit record",
		);
		const client = getDescopeManagement(context.env, true);
		const [appsResponse, providers] = await Promise.all([
			client.management.outboundApplication.loadAllApplications(),
			listConnectionProviders(context.db),
		]);
		if (!appsResponse.ok || !appsResponse.data)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Connection providers could not be verified",
			);
		const app = appsResponse.data.find((item) => item.id === input.appId) as
			| Record<string, unknown>
			| undefined;
		if (!app)
			throw createError(ErrorCodes.NOT_FOUND, "Connection provider not found");
		const observed = inferOAuthRegistrationMode(app);
		const allowed: Record<string, readonly string[]> = {
			cimd: ["cimd"],
			dcr: ["dcr_managed"],
			pre_registered: ["pre_registered", "dcr_direct"],
		};
		if (!observed || !allowed[observed]?.includes(input.provenance))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`The Descope app is ${observed ?? "not an OAuth provider"}, which does not match ${input.provenance}`,
			);
		const dcr =
			input.provenance === "dcr_managed" || input.provenance === "dcr_direct";
		if (!dcr && input.dcrException)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a Dynamic Client Registration provenance carries an exception",
			);
		const dcrException = dcr
			? requireDcrException({
					providerId: input.appId,
					exception: input.dcrException,
					recordedBy: context.descopeUserId ?? context.user?.sub ?? null,
				})
			: null;
		const template = buildConnectionProviderMaps(providers).byDescopeAppId.get(
			input.appId,
		);
		const providerId = template?.id ?? input.appId;
		await recordConnectionProviderRegistration(context.db, {
			id: providerId,
			provenance: input.provenance,
			dcrException,
			name: template?.name ?? stringOrNull(app.name) ?? input.appId,
		});
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "connection_provider.registration_recorded",
			resourceType: "connection_provider",
			resourceId: providerId,
			metadata: {
				...actor.actorMetadata,
				appId: input.appId,
				provenance: input.provenance,
				dcrExceptionRecorded: dcrException !== null,
				dcrReviewBy: dcrException?.reviewBy ?? null,
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
		return {
			appId: input.appId,
			providerId,
			provenance: input.provenance,
			dcrReviewBy: dcrException?.reviewBy ?? null,
		};
	});
