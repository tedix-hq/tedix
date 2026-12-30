import type { OAuthUserContext } from "./auth-descope";
import { resolveHumanMcpSelection } from "./human-mcp-grant";
import {
	humanMcpGrantFailureResponse,
	type MultiOrgMcpSelection,
} from "./human-mcp-grant-cache";
import {
	PRE_TOOL_REFUSAL_RESERVE_MS,
	type requestPhaseTimings,
} from "./mcp/phase-timings";
import { jwtTenantMatchesApp } from "./lib/tenant-match";
import type { McpAccessDenialReason } from "./mcp/security-decision";
import { isReadOnlyToolCall } from "./read-only-tool-call";
import {
	applyRequestAihClient,
	resolveRequestAihClient,
} from "./request-auth-aih-client";
import type { ResolvedApp } from "./resolution-types";
import {
	resolveTediProfileAuth,
	tediProfileFailureResponse,
} from "./tedi-profile-auth";

export async function authenticateRequestOAuth({
	request,
	headers,
	hostname,
	env,
	ctx,
	earlyResolvedApp,
	authResult,
	trustedBrowserBridge,
	expectedAudience,
	includeTenantPolicyPresence,
	phaseTimings,
	markAuth,
	recordAuthRefusal,
}: {
	request: Request;
	headers: Headers;
	hostname: string;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	earlyResolvedApp: ResolvedApp | null;
	authResult: OAuthUserContext;
	trustedBrowserBridge: boolean;
	expectedAudience: string | null | undefined;
	includeTenantPolicyPresence: boolean;
	phaseTimings: ReturnType<typeof requestPhaseTimings>;
	markAuth: (stage: string) => void;
	recordAuthRefusal: (
		reason: McpAccessDenialReason,
		response: Response,
	) => Response;
}): Promise<MultiOrgMcpSelection | Response | null> {
	if (authResult.userId) headers.set("x-tedix-auth-user-id", authResult.userId);
	if (authResult.organizationId)
		headers.set("x-tedix-auth-org-id", authResult.organizationId);
	if (authResult.email) headers.set("x-tedix-auth-email", authResult.email);
	if (authResult.clientId)
		headers.set("x-tedix-auth-client-id", authResult.clientId);
	const jwtPayload = authResult.payload as Record<string, unknown>;
	const mcpServerId = earlyResolvedApp?.metadata?.mcpConfig
		?.descopeResourceId as string | undefined;

	const client = await resolveRequestAihClient({
		request,
		hostname,
		env,
		ctx,
		earlyResolvedApp,
		authResult,
		mcpServerId,
		markAuth,
	});
	if (client instanceof Response) return client;
	const { aihM2mClient, aihM2mTediProfileAuth, tediClaims } = client;
	let multiOrgSelection: MultiOrgMcpSelection | null = null;

	if (
		!tediClaims &&
		!aihM2mClient &&
		!trustedBrowserBridge &&
		authResult.localDemo !== true
	) {
		const config = earlyResolvedApp?.metadata?.mcpConfig;
		if (!mcpServerId || !expectedAudience)
			return recordAuthRefusal(
				"human_mcp_resource_not_configured",
				Response.json(
					{ error: "human_mcp_resource_not_configured" },
					{ status: 503 },
				),
			);
		const resolved = await resolveHumanMcpSelection(authResult.payload, env, {
			audience: expectedAudience,
			accessTokenDigest: authResult.accessTokenDigest,
			mcpServerId,
			multiOrganization: config?.multiOrgConsent === true,
			targetOrganization:
				request.headers.get("X-Tedix-Organization") ?? undefined,
			isReadOnlyCall: () => isReadOnlyToolCall(request, earlyResolvedApp),
			waitUntil: (promise) => ctx.waitUntil(promise),
			maxBudgetMs: phaseTimings.preToolBudgetMs(PRE_TOOL_REFUSAL_RESERVE_MS),
		});
		markAuth("grant");
		if (!resolved.ok) return humanMcpGrantFailureResponse(resolved, hostname);
		const selection = resolved.selection;
		if (selection.consentRevision) {
			headers.set("x-tedix-auth-consent-revision", selection.consentRevision);
			headers.set("x-tedix-auth-consent-resource-id", mcpServerId);
		}
		// A refreshed provider token cannot exceed this installation's consent.
		if (selection.effectiveScopes !== undefined)
			authResult.scopes = selection.effectiveScopes;
		if (Array.isArray(selection.allowedTools)) {
			headers.set(
				"x-tedix-auth-allowed-tools",
				JSON.stringify(selection.allowedTools),
			);
		}
		if (config?.multiOrgConsent === true) multiOrgSelection = selection;
		else {
			const [granted, ...others] = selection.organizations;
			if (
				!granted ||
				others.length > 0 ||
				granted.organizationId !== earlyResolvedApp?.app.organizationId
			)
				return recordAuthRefusal(
					"human_mcp_tenant_mismatch",
					Response.json(
						{ error: "human_mcp_tenant_mismatch" },
						{ status: 403 },
					),
				);
			// The token names the sign-in provider's tenant ("org_tedix"). Pass on
			// the organization UUID the live grant just confirmed, as Connect does;
			// otherwise the caller looks like a member of another organization.
			headers.set("x-tedix-auth-org-id", granted.organizationId);
		}
	}
	// The Tedix OS page has no grant to read the organization from. Its session
	// also names only the provider's tenant, so pass on this gateway's
	// organization once that tenant is confirmed to own it. Any other session
	// keeps its tenant ID and the access check refuses it.
	if (trustedBrowserBridge && !tediClaims && !aihM2mClient) {
		const organizationId = earlyResolvedApp?.app.organizationId;
		if (
			organizationId &&
			(await jwtTenantMatchesApp(jwtPayload, organizationId, env)).ok
		)
			headers.set("x-tedix-auth-org-id", organizationId);
	}
	if (tediClaims) {
		// First-class tedi identity: access key → JWT exchange.
		// Requires explicit top-level claims: tediId, entityType, descopeUserId.
		// Resolve capability profile + real org ID from D1 via API service binding.
		headers.set("x-tedix-auth-tedi-id", tediClaims.tediId);
		headers.set("x-tedix-auth-user-id", tediClaims.descopeUserId);
		headers.set("x-tedix-auth-type", "tedi");
		headers.set("x-tedix-auth-credential-mode", "direct-tedi-jwt");
		const directTediAuth = await resolveTediProfileAuth(env, tediClaims.tediId);
		if (directTediAuth.status !== "active") {
			return recordAuthRefusal(
				"tedi_profile_validation_failed",
				tediProfileFailureResponse(directTediAuth, "direct-tedi-jwt"),
			);
		}
		// Override Descope tenant ID (e.g. "org_tedix") with real D1 org
		// UUID. Without this, tedi-originated calls query the wrong org.
		if (directTediAuth.orgId) {
			headers.set("x-tedix-auth-org-id", directTediAuth.orgId);
		}
		headers.set("x-tedix-auth-scopes", directTediAuth.scopes.join(" "));
		if (directTediAuth.selfSkillTediSlug)
			headers.set(
				"x-tedix-auth-self-skill-tedi-slug",
				encodeURIComponent(directTediAuth.selfSkillTediSlug),
			);
		if (directTediAuth.mcpEndpoints !== undefined)
			headers.set(
				"x-tedix-auth-mcp-endpoints",
				JSON.stringify(directTediAuth.mcpEndpoints),
			);
	} else if (aihM2mClient) {
		return applyRequestAihClient({
			headers,
			env,
			ctx,
			earlyResolvedApp,
			aihM2mClient,
			aihM2mTediProfileAuth,
			mcpServerId,
			isFederatedWorkload: jwtPayload.tedixWorkloadFederation === true,
			includeTenantPolicyPresence,
			phaseTimings,
			markAuth,
			recordAuthRefusal,
		});
	} else if (authResult.scopes) {
		// Human OAuth token — scopes come from AIH policy
		headers.set("x-tedix-auth-scopes", authResult.scopes.join(" "));
		const tediId =
			typeof jwtPayload?.tediId === "string" ? jwtPayload.tediId : undefined;
		if (tediId) {
			headers.set("x-tedix-auth-tedi-id", tediId);
		}
	}
	// Note: human callers (no tediId in token) get resolved later
	// after app resolution provides the organizationId
	return multiOrgSelection;
}
