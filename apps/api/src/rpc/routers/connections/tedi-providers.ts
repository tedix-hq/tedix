import { getDescopeManagement } from "../../../lib/descope-management";
import { createScopeMiddleware } from "../../orpc-authorization";
import { type BaseContext } from "../../orpc";
import { type ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import { uploadTenantApiKeyToken } from "@tedix/auth/connection-token-uploads";
import { deleteTenantTokens } from "@tedix/auth/stored-connection-tokens";
import { createConnectionProvider } from "@tedix/auth/connection-providers";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { createConnectionProviderOwnership } from "@tedix/db/queries/connection-providers";
import { clearRefusedAccounts } from "@tedix/db/queries/refused-accounts";
import { updateSharedConnections } from "@tedix/db/queries/shared-connection-records";
import { auditActor } from "../../audit-helpers";
import { composeApiKeyCredential } from "./api-key-credential";
import { tediOs } from "./policy-resolution";
import { resolveTediTenantId } from "./connection-tenant-resolution";

type TediProviderAuditAction =
	| "connection.tedi_provider.created"
	| "connection.tedi_provider.api_key_stored"
	| "connection.tedi_provider.disconnected";

/** Record a tedi provider change. Never pass credential material here. */
async function auditTediProviderChange(
	context: BaseContext,
	organizationId: string,
	action: TediProviderAuditAction,
	ids: { providerId: string; tediId: string },
): Promise<void> {
	const { actorId, actorType } = auditActor(context);
	await insertAuditEvent(context.db, {
		organizationId,
		actorId,
		actorType,
		action,
		resourceType: "connection_provider",
		resourceId: ids.providerId,
		metadata: { providerId: ids.providerId, tediId: ids.tediId },
	});
}

/**
 * Create a connection provider scoped to a specific tedi.
 *
 * Uses tedi JWT authentication. Registers a new Descope Outbound Application
 * that the tedi can later connect to and store tokens for.
 */
export const createTediProvider = tediOs.createTediProvider
	.use(createScopeMiddleware("apps:write"))
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				tediId: string;
				name: string;
				description?: string;
				logo?: string;
				type: "oauth" | "api_key";
				clientId?: string;
				clientSecret?: string;
				authorizationUrl?: string;
				tokenUrl?: string;
				discoveryUrl?: string;
				pkce?: boolean;
				defaultScopes?: string[];
				credentialProfile?: ConnectionCredentialProfile;
			};
			context: BaseContext;
		}) => {
			const { organizationId } = await resolveTediTenantId(
				context,
				input.tediId,
			);
			const result = await createConnectionProvider(context.env, {
				name: input.name,
				type: input.type,
				description: input.description,
				logo: input.logo,
				clientId: input.clientId,
				clientSecret: input.clientSecret,
				authorizationUrl: input.authorizationUrl,
				tokenUrl: input.tokenUrl,
				discoveryUrl: input.discoveryUrl,
				pkce: input.pkce,
				defaultScopes: input.defaultScopes,
				credentialProfile: input.credentialProfile,
			});
			await createConnectionProviderOwnership(context.db, {
				appId: result.id,
				organizationId,
			});
			await auditTediProviderChange(
				context,
				organizationId,
				"connection.tedi_provider.created",
				{ providerId: result.id, tediId: input.tediId },
			);
			console.log(
				`[Connections] Created tedi provider: appId=${result.id} name=${input.name} tediId=${input.tediId}`,
			);
			return {
				appId: result.id,
				name: input.name,
			};
		},
	);

/**
 * Store an API key for a tedi-scoped connection provider.
 */
export const storeTediApiKey = tediOs.storeTediApiKey
	.use(createScopeMiddleware("apps:write"))
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				tediId: string;
				providerId: string;
				apiKey?: string;
				credentialFields?: Record<string, string>;
			};
			context: BaseContext;
		}) => {
			const { organizationId, descopeTenantId } = await resolveTediTenantId(
				context,
				input.tediId,
			);
			const apiKey = await composeApiKeyCredential({
				db: context.db,
				organizationId,
				providerId: input.providerId,
				apiKey: input.apiKey,
				credentialFields: input.credentialFields,
				env: context.env,
			});
			await uploadTenantApiKeyToken(getDescopeManagement(context.env, true), {
				appId: input.providerId,
				tenantId: descopeTenantId,
				apiKey,
			});
			await updateSharedConnections(context.db, organizationId, {
				connected: [input.providerId],
			});
			await auditTediProviderChange(
				context,
				organizationId,
				"connection.tedi_provider.api_key_stored",
				{ providerId: input.providerId, tediId: input.tediId },
			);
			return {
				success: true as const,
				message: "API key stored in Descope Token Vault",
			};
		},
	);

/**
 * Disconnect a tedi from a connection provider.
 *
 * Uses tedi JWT authentication. Deletes the provider's default tenant token
 * within the tedi's organization, leaving named accounts alone.
 */
export const disconnectTediProvider = tediOs.disconnectTediProvider
	.use(createScopeMiddleware("apps:write"))
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				tediId: string;
				appId: string;
			};
			context: BaseContext;
		}) => {
			const { organizationId, descopeTenantId } = await resolveTediTenantId(
				context,
				input.tediId,
			);
			const client = getDescopeManagement(context.env, true);
			const deleted = await deleteTenantTokens(
				client,
				input.appId,
				descopeTenantId,
			);
			if (!deleted) {
				return {
					success: true as const,
					message: "No default token to disconnect",
				};
			}
			await updateSharedConnections(context.db, organizationId, {
				disconnected: [input.appId],
			});
			await clearRefusedAccounts(context.db, { organizationId }, [input.appId]);
			await auditTediProviderChange(
				context,
				organizationId,
				"connection.tedi_provider.disconnected",
				{ providerId: input.appId, tediId: input.tediId },
			);
			console.log(
				`[Connections] Disconnected tedi provider: appId=${input.appId} tediId=${input.tediId}`,
			);
			return {
				success: true as const,
				message: "Provider disconnected and tokens deleted",
			};
		},
	);
