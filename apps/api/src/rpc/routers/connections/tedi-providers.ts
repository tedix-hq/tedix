import { getDescopeManagement } from "../../../lib/descope-management";
import { createScopeMiddleware } from "../../orpc-authorization";
import { type BaseContext } from "../../orpc";
import { type ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import { uploadTenantApiKeyToken } from "@tedix/auth/connection-token-uploads";
import {
	createConnectionProvider,
	deleteTenantTokens,
} from "@tedix/auth/connection-providers";
import { createConnectionProviderOwnership } from "@tedix/db/queries/connection-providers";
import { tediOs } from "./policy-resolution";
import { resolveTediTenantId } from "./connection-tenant-resolution";
import { composeApiKeyCredential } from "./provider-discovery";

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
			const { descopeTenantId } = await resolveTediTenantId(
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
			console.log(
				`[Connections] Disconnected tedi provider: appId=${input.appId} tediId=${input.tediId}`,
			);
			return {
				success: true as const,
				message: "Provider disconnected and tokens deleted",
			};
		},
	);
