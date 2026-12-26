import { AUTHZ } from "../../orpc-authorization";
import { requireOrgId } from "../../org-scope";
import { authedOs } from "./policy-resolution";
import { buildOAuthOutputConfig } from "./provider-create-config";
import {
	installStoredProvider,
	persistProviderIssuerPin,
} from "./provider-create-install";
import {
	createApiKeyProvider,
	rethrowMcpProviderStorageError,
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
			}).catch(rethrowMcpProviderStorageError);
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
