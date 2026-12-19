import { getDescopeManagement } from "../../../lib/descope-management";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	uploadTenantApiKeyToken,
	uploadUserApiKeyToken,
} from "@tedix/auth/connection-token-uploads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { type OrgContext, withOrg } from "../../org-scope";
import { requireUserId } from "./connection-tenant-resolution";
import { authedOs } from "./policy-resolution";
import { composeApiKeyCredential } from "./provider-discovery";

/**
 * Store an API-key credential in Descope AIH Token Vault.
 *
 * Distinct project credentials are modeled as distinct outbound app IDs
 * (`promptwatch-tedix`, `promptwatch-{project}`, etc.), so this endpoint only
 * needs the target providerId and desired user/tenant token scope.
 */
export const storeApiKey = authedOs.storeApiKey
	.use(AUTHZ.integrationAppsWrite)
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
			const orgId = context.organizationId;
			const org = await getOrganizationById(context.db, orgId);
			if (!org?.descopeTenantId) {
				throw createError(
					org ? ErrorCodes.CONFLICT : ErrorCodes.NOT_FOUND,
					"Organization does not have a Descope tenant configured",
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
			const isUserScoped = input.tokenScope === "user";
			if (isUserScoped) {
				await uploadUserApiKeyToken(client, {
					appId: input.providerId,
					userId: requireUserId(context),
					tenantId: org.descopeTenantId,
					apiKey,
				});
			} else {
				await uploadTenantApiKeyToken(client, {
					appId: input.providerId,
					tenantId: org.descopeTenantId,
					apiKey,
				});
			}
			return {
				success: true as const,
				message: "API key stored in Descope Token Vault",
			};
		},
	);
