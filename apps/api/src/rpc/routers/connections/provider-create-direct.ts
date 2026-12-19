import {
	createConnectionProviderOwnership,
	recordConnectionProviderRegistration,
} from "@tedix/db/queries/connection-providers";
import { requireDcrException } from "./provider-dcr";
import type { ConnectionProviderDcrException } from "@tedix/api-contract/schemas/connection-provider-config";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { type ConnectionCredentialProfile } from "@tedix/api-contract/schemas/connection-provider-templates";
import {
	createConnectionProvider,
	createConnectionProviderWithId,
} from "@tedix/auth/connection-providers";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { type OrgContext, withOrg } from "../../org-scope";
import { authedOs } from "./policy-resolution";

/**
 * Create a new connection provider (Descope Outbound Application).
 *
 * Registers an OAuth/OIDC or API key provider that organization members
 * and tedis can later connect to.
 */
export const createProvider = authedOs.createProvider
	.use(AUTHZ.integrationAppsWrite)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				id?: string;
				name: string;
				description?: string;
				logo?: string;
				type: "oauth" | "api_key";
				clientId?: string;
				clientSecret?: string;
				authorizationUrl?: string;
				authorizationUrlParams?: Array<{
					key: string;
					value: string;
				}>;
				tokenUrl?: string;
				tokenUrlParams?: Array<{
					key: string;
					value: string;
				}>;
				revocationUrl?: string;
				discoveryUrl?: string;
				pkce?: boolean;
				defaultScopes?: string[];
				defaultRedirectUrl?: string;
				callbackDomain?: string;
				accessType?: "offline" | "online";
				prompt?: Array<"none" | "login" | "consent" | "select_account">;
				useDcr?: boolean;
				dcrUrl?: string;
				dcrException?: ConnectionProviderDcrException;
				credentialProfile?: ConnectionCredentialProfile;
			};
			context: OrgContext;
		}) => {
			const dcrException =
				input.useDcr === true
					? requireDcrException({
							providerId: input.id ?? input.name,
							exception: input.dcrException,
							recordedBy: context.descopeUserId ?? context.user?.sub ?? null,
						})
					: null;
			const config = {
				name: input.name,
				type: input.type,
				description: input.description,
				logo: input.logo,
				clientId: input.clientId,
				clientSecret: input.clientSecret,
				authorizationUrl: input.authorizationUrl,
				authorizationUrlParams: input.authorizationUrlParams,
				tokenUrl: input.tokenUrl,
				tokenUrlParams: input.tokenUrlParams,
				revocationUrl: input.revocationUrl,
				discoveryUrl: input.discoveryUrl,
				pkce: input.pkce,
				defaultScopes: input.defaultScopes,
				defaultRedirectUrl: input.defaultRedirectUrl,
				callbackDomain: input.callbackDomain,
				accessType: input.accessType,
				prompt: input.prompt,
				useDcr: input.useDcr,
				dcrUrl: input.dcrUrl,
				credentialProfile: input.credentialProfile,
			};

			// A caller-chosen provider id can collide with or overwrite another
			// tenant's project-global provider (createConnectionProviderWithId is
			// an upsert). Tenants may create providers (additive self-service) but
			// must take a generated id; only platform principals may pin an id.
			if (input.id && !isPlatformPrincipal(context)) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Specifying an explicit connection-provider id is restricted to platform administrators.",
				);
			}
			const result = input.id
				? await createConnectionProviderWithId(input.id, config, context.env)
				: await createConnectionProvider(context.env, config);
			await createConnectionProviderOwnership(context.db, {
				appId: result.id,
				organizationId: context.organizationId,
			});
			if (dcrException)
				await recordConnectionProviderRegistration(context.db, {
					id: result.id,
					provenance: "dcr_managed",
					dcrException,
					name: input.name,
					description: input.description ?? null,
					icon: input.logo ?? null,
				});
			console.log(
				`[Connections] Created provider: appId=${result.id} name=${input.name}`,
			);
			return {
				appId: result.id,
				name: input.name,
			};
		},
	);
