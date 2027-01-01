import type { AihM2mClientScopeContext } from "./aih-m2m-client-registration";
import { resolveExternalAgentSessionAuth } from "./external-agent-aih-authority";
import { readExternalAgentSessionAuth } from "./external-agent-session-cache";
import {
	externalAgentValidationFailureResponse,
	recordExternalAgentValidation,
} from "./external-agent-validation";
import { gatewayChecks } from "./gateway-checks";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import { gatewayReadBinding } from "./lib/gateway-read-cache";
import { hedgeSlowCheck } from "./lib/hedge-slow-check";
import { withStepBudget } from "./lib/step-budget";
import {
	PRE_TOOL_LIVE_SESSION_DEADLINE_MS,
	PRE_TOOL_REFUSAL_RESERVE_MS,
	type requestPhaseTimings,
} from "./mcp/phase-timings";
import type { ResolvedApp } from "./resolution-types";
import { preToolDeadlineResponse } from "./upstream";

/**
 * Longest one external-agent session check may hold a call. Past it the call
 * is refused as unavailable, with the caller told to retry; the check reads
 * the API, which has answered in over 20 s while its database was saturated.
 */
const EXTERNAL_AGENT_SESSION_BUDGET_MS = 3_000;
/**
 * Budget for a check with no cached answer, which must wait for apps/api. A
 * new API isolate answered it in 4 to 5 s on 18 Dec while it loaded, and in
 * 6.6 s on 20 Dec, past the 5.8 s left of a 7.5 s budget. A tools/call also
 * extends its pre-tool deadline to {@link PRE_TOOL_LIVE_SESSION_DEADLINE_MS}
 * and caps this budget to the time left before it.
 */
const EXTERNAL_AGENT_SESSION_LIVE_BUDGET_MS = 10_000;

/** The pre-tool deadline already refused this call, so no check starts for it. */
class CallAlreadyRefusedError extends Error {}

function liveSessionBudgetMs(
	phaseTimings: ReturnType<typeof requestPhaseTimings>,
): number {
	if (phaseTimings.preToolBudgetMs() === undefined)
		return EXTERNAL_AGENT_SESSION_LIVE_BUDGET_MS;
	phaseTimings.extendDeadline(PRE_TOOL_LIVE_SESSION_DEADLINE_MS);
	return Math.min(
		EXTERNAL_AGENT_SESSION_LIVE_BUDGET_MS,
		phaseTimings.preToolBudgetMs(PRE_TOOL_REFUSAL_RESERVE_MS) ??
			EXTERNAL_AGENT_SESSION_LIVE_BUDGET_MS,
	);
}

export async function authenticateExternalAgentSession({
	headers,
	env,
	ctx,
	earlyResolvedApp,
	clientRecordId,
	scopes,
	externalAgentIdentity,
	mcpServerId,
	isFederatedWorkload,
	includeTenantPolicyPresence,
	phaseTimings,
	markAuth,
}: {
	headers: Headers;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	earlyResolvedApp: ResolvedApp | null;
	clientRecordId: string;
	scopes: string[];
	externalAgentIdentity: NonNullable<AihM2mClientScopeContext["externalAgent"]>;
	mcpServerId: string | undefined;
	isFederatedWorkload: boolean;
	includeTenantPolicyPresence: boolean;
	phaseTimings: ReturnType<typeof requestPhaseTimings>;
	markAuth: (stage: string) => void;
}): Promise<MultiOrgMcpSelection | Response | null> {
	const validationStartedAt = performance.now();
	const requestStartedAt = new Date().toISOString();
	const connectGateway =
		earlyResolvedApp?.metadata?.mcpConfig?.multiOrgConsent === true;
	let externalAgent: Awaited<
		ReturnType<typeof resolveExternalAgentSessionAuth>
	>;
	try {
		externalAgent = await phaseTimings.step("external_agent_session", () => {
			let budgetMs = EXTERNAL_AGENT_SESSION_BUDGET_MS;
			const checks = gatewayChecks(env);
			const resolve = (authService: Fetcher) =>
				resolveExternalAgentSessionAuth(
					{ GATEWAY_AUTH: authService },
					externalAgentIdentity,
					clientRecordId,
					scopes,
					false,
					connectGateway,
					includeTenantPolicyPresence,
				);
			const check = readExternalAgentSessionAuth(
				JSON.stringify([
					externalAgentIdentity.organizationId,
					externalAgentIdentity.principalId,
					externalAgentIdentity.sessionId,
					clientRecordId,
					[...scopes].sort(),
					connectGateway,
					includeTenantPolicyPresence,
				]),
				() => {
					// The shared cache read may have consumed the remaining budget.
					// preToolBudgetMs floors exhausted budgets at 1 ms.
					const remaining = phaseTimings.preToolBudgetMs(
						PRE_TOOL_REFUSAL_RESERVE_MS,
					);
					if (remaining === 1) {
						throw Object.assign(new Error("Session check deadline reached"), {
							retryable: true,
						});
					}
					// A live check can reach a new isolate seconds late (5.8 s on
					// 21 Dec, in the API), so a slow one also sends a fresh request,
					// bypassing the coalesced read. Each answer is validated alike.
					return hedgeSlowCheck(
						resolve(
							clientRecordId.startsWith("session:")
								? checks
								: (gatewayReadBinding(checks) as Fetcher),
						),
						Date.now() + Math.min(budgetMs, remaining ?? budgetMs),
						() => resolve(checks),
					);
				},
				(promise) => ctx.waitUntil(promise),
				() => {
					// A slow app lookup can outlive the deadline: on 23 and 24 Dec callers
					// were refused at 4 s and this step began 10 to 20 s later with
					// 1 ms left, logging a session failure no caller received.
					if (phaseTimings.refusedBeforeTool)
						throw new CallAlreadyRefusedError();
					budgetMs = liveSessionBudgetMs(phaseTimings);
				},
			);
			return withStepBudget(
				"external_agent_session_auth",
				budgetMs,
				check,
				undefined,
				"warn",
			);
		});
	} catch (error) {
		if (error instanceof CallAlreadyRefusedError)
			return preToolDeadlineResponse();
		recordExternalAgentValidation({
			env,
			appId: earlyResolvedApp?.app.id,
			appSlug: earlyResolvedApp?.app.slug,
			organizationId: externalAgentIdentity.organizationId,
			durationMs: performance.now() - validationStartedAt,
			error,
		});
		return externalAgentValidationFailureResponse(error);
	}
	recordExternalAgentValidation({
		env,
		appId: earlyResolvedApp?.app.id,
		appSlug: earlyResolvedApp?.app.slug,
		organizationId: externalAgent.principal.organizationId,
		durationMs: performance.now() - validationStartedAt,
	});
	markAuth("session");
	headers.delete("x-tedix-auth-user-id");
	headers.delete("x-tedix-auth-tedi-id");
	headers.set("x-tedix-auth-type", "external_agent");
	headers.set("x-tedix-auth-org-id", externalAgent.principal.organizationId);
	headers.set("x-tedix-auth-external-principal-id", externalAgent.principal.id);
	headers.set("x-tedix-auth-external-session-id", externalAgent.session.id);
	headers.set("x-tedix-auth-external-client-record-id", clientRecordId);
	headers.set("x-tedix-auth-external-request-started-at", requestStartedAt);
	if (!isFederatedWorkload && mcpServerId) {
		headers.set("x-tedix-auth-external-mcp-server-id", mcpServerId);
	}
	headers.set("x-tedix-auth-external-harness", externalAgent.session.harness);
	headers.set(
		"x-tedix-auth-external-model",
		`${externalAgent.session.modelProvider}:${externalAgent.session.modelId}:${externalAgent.session.modelVersion}`,
	);
	headers.set("x-tedix-auth-scopes", externalAgent.scopes.join(" "));
	if (externalAgent.tenantPolicyFenced !== undefined) {
		headers.set(
			"x-tedix-auth-tenant-policy-fenced",
			String(externalAgent.tenantPolicyFenced),
		);
	}
	// Connect serves an external agent only in its own organization:
	// the session is the authority, so the selection is that one
	// organization's gateway, never a human consent selection.
	if (connectGateway) {
		const gateway = externalAgent.connectGateway;
		if (!gateway)
			return new Response(
				JSON.stringify({ error: "organization_gateway_unavailable" }),
				{
					status: 503,
					headers: { "Content-Type": "application/json" },
				},
			);
		return {
			effectiveScopes: externalAgent.scopes,
			organizations: [
				{
					organizationId: externalAgent.principal.organizationId,
					descopeTenantId: gateway.descopeTenantId,
					gatewaySlug: gateway.slug,
				},
			],
		};
	}

	return null;
}
