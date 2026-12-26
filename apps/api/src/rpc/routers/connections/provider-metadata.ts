import { getDescopeManagement } from "../../../lib/descope-management";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext } from "../../orpc";
import {
	deleteConnectionProvider,
	updateConnectionProviderMetadataWithId,
} from "@tedix/auth/connection-providers";
import { deleteConnectionProviderOwnership } from "@tedix/db/queries/connection-providers";
import { requireProviderManagement } from "./provider-ownership";
import { authedOs } from "./policy-resolution";
import { forgetShownProviderApps } from "./saved-provider-apps";

/**
 * Update non-secret display metadata for an existing Descope outbound app.
 *
 * This intentionally does not recreate providers and does not touch OAuth
 * client settings or token-vault credentials. Use it for logo/name/description
 * drift between catalog apps and Descope's connection surface.
 */
export const updateProviderMetadata = authedOs.updateProviderMetadata
	.use(AUTHZ.integrationAppsWrite)
	.handler(async ({ input, context }) => {
		await requireProviderManagement(context, input.appId);
		const result = await updateConnectionProviderMetadataWithId(
			input.appId,
			{
				name: input.name,
				description: input.description,
				logo: input.logo === null ? "" : input.logo,
				defaultScopes: input.defaultScopes,
			},
			context.env,
		);
		await forgetShownProviderApps(context.env);
		console.log(`[Connections] Updated provider metadata: appId=${result.id}`);
		return {
			appId: result.id,
			success: true as const,
		};
	});

/**
 * Delete a connection provider (Descope Outbound Application).
 *
 * Irreversible — removes the provider and all associated token storage.
 */
export const deleteProvider = authedOs.deleteProvider
	.use(AUTHZ.integrationAppsWrite)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				appId: string;
			};
			context: BaseContext;
		}) => {
			await requireProviderManagement(context, input.appId);
			const client = getDescopeManagement(context.env, true);
			await deleteConnectionProvider(client, input.appId);
			await deleteConnectionProviderOwnership(context.db, input.appId);
			await forgetShownProviderApps(context.env);
			console.log(`[Connections] Deleted provider: appId=${input.appId}`);
			return {
				success: true as const,
				message: "Provider deleted",
			};
		},
	);
