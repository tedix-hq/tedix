import { callRpc } from "@tedix/api-client/internal";
import { GatewayBrowserTokenError } from "@tedix/auth/gateway-browser-token-shared";
import { verifyGatewayBrowserToken } from "@tedix/auth/gateway-browser-token-verify";
import { embeddedApi } from "./embedded-api";
import type { ResolvedTedi } from "./isolate-health";

export async function authenticateEmbeddedCapability(
	token: string,
	origin: string,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<{
	// An embedded session always names its conversation: a token without a
	// session key is refused here, before any operation reads or writes.
	claims: Awaited<ReturnType<typeof verifyGatewayBrowserToken>> & {
		sessionKey: string;
	};
	origin: string;
}> {
	if (!origin || !token || !env.SECRETS_MASTER_KEY) {
		throw new Error("Unauthorized embedded capability");
	}
	try {
		const claims = await verifyGatewayBrowserToken(token, {
			expectedTediId: tedi.id,
			expectedTenantId: tedi.organizationDescopeTenantId,
			secret: env.SECRETS_MASTER_KEY,
		});
		const { sessionKey } = claims;
		if (
			!claims.allowedOrigin ||
			claims.allowedOrigin !== origin ||
			!sessionKey
		) {
			throw new Error("Forbidden embedded capability");
		}
		if (claims.providerInstallationId) {
			if (
				!claims.providerAppId ||
				!claims.hostOrganizationId ||
				!claims.hostUserId
			)
				throw new Error("Embedded host identity is incomplete");
			const access = await callRpc<{ allowed: boolean; reason: string }>(
				"tedis/authorizeEmbeddedWidgetAccess",
				{
					installationId: claims.providerInstallationId,
					providerAppId: claims.providerAppId,
					externalTenantId: claims.hostOrganizationId,
					allowedOrigin: origin,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:read"),
			);
			if (!access.allowed)
				throw new Error(`Embedded assistant access denied: ${access.reason}`);
		}
		return { claims: { ...claims, sessionKey }, origin };
	} catch (error) {
		if (!(error instanceof GatewayBrowserTokenError)) throw error;
		throw new Error("Unauthorized embedded capability");
	}
}
