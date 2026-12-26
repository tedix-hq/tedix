import { getDescopeManagement } from "../../../lib/descope-management";
import {
	userHoldsPermission,
	withAuthorization,
} from "../../orpc-authorization";
import { ErrorCodes, createError, createUnavailableError } from "../../orpc";
import { fetchConnectionToken } from "@tedix/auth/connections";
import {
	uploadTenantApiKeyToken,
	uploadUserApiKeyToken,
} from "@tedix/auth/connection-token-uploads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	personalConnectionEntry,
	updatePersonalConnections,
} from "@tedix/db/queries/personal-connection-records";
import { updateSharedConnections } from "@tedix/db/queries/shared-connection-records";
import { type OrgContext, withOrg } from "../../org-scope";
import { composeApiKeyCredential } from "./api-key-credential";
import { requireUserId } from "./connection-tenant-resolution";
import { authedOs } from "./policy-resolution";
import { readConnectionProviders } from "./provider-read";

/**
 * Store an API-key credential in Descope AIH Token Vault.
 *
 * Distinct project credentials are modeled as distinct outbound app IDs
 * (`promptwatch-tedix`, `promptwatch-{project}`, etc.), so this endpoint only
 * needs the target providerId and desired user/tenant token scope.
 */
export const storeApiKey = authedOs.storeApiKey
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"A signed-in member can save only their own key for an installed provider that supports personal keys. Organization keys require integration administration.",
			},
			"apps:write",
		),
	)
	.use(withOrg)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				providerId: string;
				apiKey?: string;
				credentialFields?: Record<string, string>;
				tokenScope?: "tenant" | "user";
			};
			context: OrgContext;
		}) => {
			const personal = input.tokenScope === "user";
			if (personal && context.authType !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Sign in to save a personal API key",
				);
			const permission = personal ? "apps:read" : "integrations:manage";
			if (
				context.authType === "user" &&
				!userHoldsPermission(context, permission)
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					`Insufficient permissions. Required: ${permission}`,
				);

			const orgId = context.organizationId;
			const org = await getOrganizationById(context.db, orgId);
			if (!org?.descopeTenantId) {
				throw createError(
					org ? ErrorCodes.CONFLICT : ErrorCodes.NOT_FOUND,
					"Organization does not have a Descope tenant configured",
				);
			}
			if (personal) {
				const { data } = await readConnectionProviders(context);
				const provider = data.find((entry) => entry.appId === input.providerId);
				if (!provider || (!provider.referencedByOrg && !provider.ownedByOrg))
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Connection provider is not installed for this organization",
					);
				if (
					provider.connectionType !== "api_key" ||
					!provider.supportedScopes.includes("user")
				)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"This provider does not accept personal API keys in this organization",
					);
			}
			const apiKey = await composeApiKeyCredential({
				db: context.db,
				organizationId: orgId,
				providerId: input.providerId,
				apiKey: input.apiKey,
				credentialFields: input.credentialFields,
				env: context.env,
			});
			const client = getDescopeManagement(context.env, true);
			if (personal) {
				const userId = requireUserId(context);
				try {
					await uploadUserApiKeyToken(client, {
						appId: input.providerId,
						userId,
						tenantId: org.descopeTenantId,
						apiKey,
					});
					const stored = await fetchConnectionToken(
						client,
						input.providerId,
						userId,
						org.descopeTenantId,
					);
					if (stored?.accessToken !== apiKey || stored.reconnectNeeded)
						throw new Error("Personal API key readback did not match");
				} catch {
					throw createUnavailableError(
						"personal_api_key_unverified",
						"Tedix could not confirm the personal API key in this organization. Try saving it again.",
					);
				}
				await updatePersonalConnections(context.db, userId, {
					connected: [personalConnectionEntry(input.providerId, orgId)],
				});
			} else {
				await uploadTenantApiKeyToken(client, {
					appId: input.providerId,
					tenantId: org.descopeTenantId,
					apiKey,
				});
				await updateSharedConnections(context.db, orgId, {
					connected: [input.providerId],
				});
			}
			return {
				success: true as const,
				message: "API key stored in Descope Token Vault",
			};
		},
	);
