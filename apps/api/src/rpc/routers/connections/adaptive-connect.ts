import { getAdaptiveConnectUrl } from "@tedix/auth/connection-adaptive-connect";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { requireOrgId } from "../../org-scope";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { AUTHZ } from "../../orpc-authorization";
import {
	resolveAdaptiveConnectUserToken,
	resolveConnectionConsentScopes,
} from "./connection-tenant-resolution";
import { authedOs } from "./policy-resolution";

/**
 * Get an OAuth authorization URL by forwarding the user's Descope session JWT.
 * The caller can provide the JWT as a bearer token or in the `DS` cookie.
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
