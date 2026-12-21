import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { getAdaptiveConnectUrl } from "@tedix/auth/connection-adaptive-connect";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { requireOrgId } from "../../org-scope";
import { authedOs } from "./policy-resolution";
import {
	resolveAdaptiveConnectUserToken,
	resolveConnectionConsentScopes,
} from "./connection-tenant-resolution";
import { buildOAuthOutputConfig } from "./provider-create-config";
import {
	installStoredProvider,
	persistProviderIssuerPin,
} from "./provider-create-install";
import {
	createApiKeyProvider,
	storeOAuthProvider,
} from "./provider-create-store";
import { requireDcrException } from "./provider-dcr";
import {
	discoverOAuthProvider,
	resolveProviderCreateTarget,
} from "./provider-mcp-discovery";
import { buildProviderProvisioning } from "./provider-provisioning";
import { loadExistingStaticOAuthProvider } from "./provider-registration";

/**
 * Create a Descope outbound app from an upstream MCP protected resource.
 *
 * This is the operator-friendly path for catalog MCP apps: callers provide the
 * upstream MCP URL or a catalog app selector.
 */
export const createProviderFromMcp = authedOs.createProviderFromMcp
	.use(AUTHZ.integrationAppsWrite)
	.handler(async ({ input, context }) => {
		requireOrgId(context);
		const target = await resolveProviderCreateTarget(context, input);
		const {
			providerId,
			name,
			description,
			logo,
			providerTemplate,
			connectionType,
			connectionScopes,
		} = target;
		if (connectionType === "api_key") {
			return createApiKeyProvider(context, input, target);
		}
		const oauthCredentialProfile = providerTemplate?.credentialProfile;
		const discovered = await discoverOAuthProvider(context, input, target);
		const outputConfig = buildOAuthOutputConfig(
			providerId,
			discovered,
			oauthCredentialProfile,
		);
		const staticOAuthClientPolicy = input.staticOAuthClientPolicy ?? "preserve";
		const provisioning = buildProviderProvisioning({
			providerId,
			baseProviderId: input.baseProviderId,
			connectionType,
			connectionScope: input.connectionScope,
			connectionScopes: discovered.config.defaultScopes ?? connectionScopes,
			providerTemplate,
			credentialProfile: oauthCredentialProfile,
		});
		if (input.dryRun ?? false) {
			return {
				dryRun: true,
				created: false,
				status: "dry_run" as const,
				appId: providerId,
				name,
				config: outputConfig,
				provisioning,
				discovery: discovered.discovery,
				warnings: discovered.warnings,
			};
		}
		const existingStaticProvider =
			input.upsertExisting === false
				? null
				: await loadExistingStaticOAuthProvider({
						env: context.env,
						providerId,
					});
		if (
			existingStaticProvider &&
			discovered.config.useDcr &&
			discovered.config.dcrUrl &&
			staticOAuthClientPolicy === "preserve"
		) {
			const effectiveExistingConfig = {
				...existingStaticProvider,
				...(oauthCredentialProfile
					? {
							credentialProfile: oauthCredentialProfile,
						}
					: {}),
			};
			discovered.warnings.push(
				"Existing static OAuth client found in Descope; Tedix left the stored client secret untouched and treated the MCP provider as reconciled.",
			);
			console.log(
				`[Connections] reconciled existing MCP-derived provider: appId=${providerId} name=${name}`,
			);
			await persistProviderIssuerPin(context, {
				providerId,
				discovered,
				name,
				description,
				logo,
			});
			return {
				dryRun: false,
				created: false,
				status: "updated" as const,
				appId: providerId,
				name,
				config: effectiveExistingConfig,
				provisioning,
				discovery: discovered.discovery,
				warnings: discovered.warnings,
			};
		}
		if (
			existingStaticProvider &&
			discovered.config.useDcr &&
			discovered.config.dcrUrl &&
			staticOAuthClientPolicy === "migrate_to_dcr"
		) {
			discovered.warnings.push(
				"Existing static OAuth client found in Descope; attempting operator-requested DCR migration and leaving the existing client untouched if Descope DCR fails.",
			);
		}
		// Gate before anything is provisioned: both the Descope-managed path and
		// the direct fallback register a new client dynamically.
		const dcrException = discovered.config.useDcr
			? requireDcrException({
					providerId,
					exception: input.dcrException,
					recordedBy: context.descopeUserId ?? context.user?.sub ?? null,
				})
			: null;
		const { result, provenance, effectiveOutputConfig } =
			await storeOAuthProvider(context, input, {
				providerId,
				name,
				discovered,
				outputConfig,
				dcrException,
			});
		await installStoredProvider(context, {
			providerId,
			result,
			discovered,
			provenance,
			dcrException,
			name,
			description,
			logo,
		});
		return {
			dryRun: false,
			created: result.status === "created",
			status: result.status,
			appId: result.id,
			name,
			config: effectiveOutputConfig,
			provisioning,
			discovery: discovered.discovery,
			warnings: discovered.warnings,
		};
	});

// =============================================================================
// SCOPE ESCALATION
// =============================================================================

/**
 * Adaptive Connect — get an OAuth authorization URL for a connection.
 *
 * Forwards the user's raw JWT to Descope's Adaptive Connect endpoint
 * (`POST /v1/mgmt/outbound/app/connect`). Returns a URL to redirect the user
 * through the provider's OAuth flow. Only works with Bearer JWT auth.
 */
export const adaptiveConnect = authedOs.adaptiveConnect
	.use(AUTHZ.integrationAppsWrite)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
				redirectUrl: string;
				tenantId?: string;
				scopes?: string[];
			};
			context: BaseContext;
		}) => {
			const orgId = requireOrgId(context);
			if (input.tenantId && !isPlatformPrincipal(context)) {
				const organization = await getOrganizationById(context.db, orgId);
				if (organization?.descopeTenantId !== input.tenantId) {
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Adaptive Connect tenant does not belong to the caller organization",
					);
				}
			}

			// Adaptive Connect requires the raw user JWT, forwarded as-is. A bearer
			// header carries it for explicit bearer callers; the broker-backed OS
			// browser path sends none, so the `DS` cookie — the same JWT verbatim —
			// is the fallback.
			const userToken = resolveAdaptiveConnectUserToken(context.headers);
			if (!userToken) {
				throw createError(
					ErrorCodes.UNAUTHORIZED,
					"Adaptive Connect requires a Descope user session (Bearer JWT or DS cookie)",
				);
			}
			const requestedScopes = await resolveConnectionConsentScopes({
				db: context.db,
				orgId,
				providerId: input.appId,
				requestedScopes: input.scopes,
			});
			let url: string;
			try {
				({ url } = await getAdaptiveConnectUrl(
					input.appId,
					input.redirectUrl,
					context.env,
					userToken,
					input.tenantId,
					requestedScopes,
				));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error("[Connections] Adaptive Connect failed", {
					appId: input.appId,
					hasTenantId: Boolean(input.tenantId),
					message,
				});
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					`Could not start connecting ${input.appId}. Try again.`,
				);
			}
			console.log(
				`[Connections] Adaptive Connect URL requested: appId=${input.appId}`,
			);
			return {
				url,
			};
		},
	);
