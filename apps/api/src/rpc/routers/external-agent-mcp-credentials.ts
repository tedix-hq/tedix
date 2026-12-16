import { forgetMcpServerClients } from "../../lib/provider-facts-cache";
import { revokeExternalAgentMcpCredential } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { requireAihEnv } from "./descope-aih-env";
import {
	authOs as authed,
	requireOrganization,
	rethrowIdentityError,
	requireGatewayVerifiedSession,
} from "./external-agent-identity-policy";
import {
	deleteRevokedExternalAgentMcpClient,
	invalidateMcpClientCache,
} from "./mcp-credential-selection";

export const revokeMcpCredential = authed.revokeMcpCredential.handler(
	async ({ input, context }) => {
		const organizationId = requireOrganization(context, input.organizationId);
		requireGatewayVerifiedSession(context, input);
		let revoked: Awaited<ReturnType<typeof revokeExternalAgentMcpCredential>>;
		try {
			revoked = await revokeExternalAgentMcpCredential(context.db, {
				organizationId,
				principalId: input.principalId,
				sessionId: input.sessionId,
				clientRecordId: input.clientRecordId,
				revokedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowIdentityError(error);
		}
		const aihEnv =
			context.env.DESCOPE_PROJECT_ID && context.env.DESCOPE_MANAGEMENT_KEY
				? requireAihEnv(context.env)
				: null;
		forgetMcpServerClients(revoked.mcpServerId, input.clientRecordId);
		await deleteRevokedExternalAgentMcpClient(
			context,
			aihEnv,
			revoked.mcpServerId,
			input.clientRecordId,
		);
		await invalidateMcpClientCache(context.env, revoked.mcpServerId);
		return { success: true as const };
	},
);
