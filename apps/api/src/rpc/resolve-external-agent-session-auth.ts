import { implement } from "@orpc/server";
import { externalAgentIdentityContract } from "@tedix/api-contract/contracts/external-agent-identity";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { d1ClientFactory } from "@tedix/db/d1-client-factory";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import { hasTenantToolPolicyFenceInOrganization } from "@tedix/db/queries/tenant-tool-policy/policies";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { type BaseContext, createError, ErrorCodes } from "./orpc";
import { withAuth } from "./orpc-forwarded-identity";

export const resolveSessionAuth = implement(
	externalAgentIdentityContract.resolveSessionAuth,
)
	.$context<BaseContext>()
	.use(withAuth)
	.handler(async ({ input, context }) => {
		if (context.authType !== "service-binding") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"External-agent session resolution requires a trusted service binding",
			);
		}
		const params = { ...input, now: new Date().toISOString() };
		const lookupStartedAt = performance.now();
		let resolved = await resolveAuthorizedExternalAgentMcpSession(
			context.db,
			params,
		);
		if (!resolved && isD1CoreStore(context.env) && context.env.DB) {
			// Replica lag must not deny a newly active session or credential.
			const primary = d1ClientFactory().createDbSession(
				context.env.DB,
				null,
				"first-primary",
			);
			resolved = await resolveAuthorizedExternalAgentMcpSession(
				primary.db,
				params,
			);
		}
		context.serverTiming?.push(
			`agent-session-lookup;dur=${(performance.now() - lookupStartedAt).toFixed(1)}`,
		);
		if (!resolved) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Active external-agent session not found",
			);
		}
		const organizationId = resolved.principal.organizationId;
		// Replica lag must not let a newly recorded policy look absent. An
		// unavailable read is omitted so the gateway still checks it at dispatch.
		const [credentialScopes, connectGateway, tenantPolicyFenced] =
			await Promise.all([
				input.clientRecordId.startsWith("session:")
					? resolveProviderApprovedScopes(
							context,
							resolved.credential,
							input.fresh === true,
						)
					: resolved.credential.scopes,
				input.connectGateway
					? Promise.all([
							getOrganizationAggregatorGateways(context.db, [organizationId]),
							getOrganizationDescopeTenantId(context.db, organizationId),
						]).then(([gateways, descopeTenantId]) => {
							const slug = gateways.get(organizationId)?.slug;
							return slug && descopeTenantId ? { slug, descopeTenantId } : null;
						})
					: undefined,
				input.includeTenantPolicyPresence
					? hasTenantToolPolicyFenceInOrganization(
							isD1CoreStore(context.env) && context.env.DB
								? d1ClientFactory().createDbSession(
										context.env.DB,
										null,
										"first-primary",
									).db
								: context.db,
							organizationId,
						).catch(() => undefined)
					: undefined,
			]);
		return {
			principal: resolved.principal,
			session: resolved.session,
			credentialScopes,
			...(tenantPolicyFenced !== undefined ? { tenantPolicyFenced } : {}),
			...(connectGateway !== undefined ? { connectGateway } : {}),
		};
	});

async function resolveProviderApprovedScopes(
	context: BaseContext,
	credential: { mcpServerId: string; scopes: string[] | null },
	fresh: boolean,
): Promise<string[]> {
	const startedAt = performance.now();
	const [
		{ loadMcpServerRegistration },
		{ requireAihEnv },
		{ extractMcpApprovedScopeNames },
	] = await Promise.all([
		import("../lib/provider-facts-cache"),
		import("./routers/descope-aih-env"),
		import("../services/descope-mcp-server-reconcile"),
	]);
	const server = await loadMcpServerRegistration(
		requireAihEnv(context.env),
		credential.mcpServerId,
		{ fresh },
	);
	const approved = new Set(extractMcpApprovedScopeNames(server.approvedScopes));
	context.serverTiming?.push(
		`agent-session-scopes;dur=${(performance.now() - startedAt).toFixed(1)}`,
	);
	return (credential.scopes ?? []).filter((scope) => approved.has(scope));
}
