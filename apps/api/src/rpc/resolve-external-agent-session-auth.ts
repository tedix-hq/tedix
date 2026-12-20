import { implement } from "@orpc/server";
import { externalAgentIdentityContract } from "@tedix/api-contract/contracts/external-agent-identity";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { extractMcpApprovedScopeNames } from "../services/descope-mcp-server-reconcile";
import { loadMcpServerRegistration } from "../lib/provider-facts-cache";
import { createDbSession } from "@tedix/db/client";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import { hasTenantToolPolicyFenceInOrganization } from "@tedix/db/queries/tenant-tool-policy/policies";
import { requireAihEnv } from "./routers/descope-aih-env";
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
			const primary = createDbSession(context.env.DB, null, "first-primary");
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
		let credentialScopes = resolved.credential.scopes;
		if (input.clientRecordId.startsWith("session:")) {
			const scopeCheckStartedAt = performance.now();
			const server = await loadMcpServerRegistration(
				requireAihEnv(context.env),
				resolved.credential.mcpServerId,
				{ fresh: input.fresh === true },
			);
			const approved = new Set(
				extractMcpApprovedScopeNames(server.approvedScopes),
			);
			credentialScopes = (credentialScopes ?? []).filter((scope) =>
				approved.has(scope),
			);
			context.serverTiming?.push(
				`agent-session-scopes;dur=${(performance.now() - scopeCheckStartedAt).toFixed(1)}`,
			);
		}
		const organizationId = resolved.principal.organizationId;
		// Replica lag must not let a newly recorded policy look absent. An
		// unavailable read is omitted so the gateway still checks it at dispatch.
		const [connectGateway, tenantPolicyFenced] = await Promise.all([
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
							? createDbSession(context.env.DB, null, "first-primary").db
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
