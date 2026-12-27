import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	CALLER_TRUST_HEADER,
	type resolveCallerTrustTier,
} from "@tedix/mcp-shared/auth/caller-trust";
import { requiredTediMcpToolScope } from "@tedix/mcp-shared/auth/scopes";
import { actingMemberSubject } from "./caller-identity-resolution";
import type { ToolExecutionContext } from "./handler-types";
import { buildOperatorConsentHeader } from "./handler-request-context";
import { readToolConfigExtension } from "./tool-config-extensions";

export function applyInternalTediHeaders(
	headers: Record<string, string>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	mcpToolName: string,
	managedTediHost: string,
	callerTrustTier: ReturnType<typeof resolveCallerTrustTier>,
): void {
	if (ctx.noFunds) headers["X-Tedix-No-Funds"] = "true";
	headers["X-Tedix-Host"] = managedTediHost;
	headers["X-Service-Binding"] = "true";
	headers[CALLER_TRUST_HEADER] = callerTrustTier;
	const aggregateRemoteName = readToolConfigExtension(
		config,
		"_aggregateTediRemoteName",
	);
	const namespacedRemoteName = ctx.toolId.includes("__")
		? ctx.toolId.slice(ctx.toolId.indexOf("__") + 2)
		: ctx.toolId.includes(":")
			? ctx.toolId.slice(ctx.toolId.lastIndexOf(":") + 1)
			: ctx.toolId.includes(".")
				? ctx.toolId.slice(ctx.toolId.lastIndexOf(".") + 1)
				: null;
	// Direct tools are authorized by the name sent on the wire. Only a
	// code wrapper delegates to a separate operation inside the runtime.
	const delegatedToolName =
		mcpToolName !== "code"
			? mcpToolName
			: typeof aggregateRemoteName === "string"
				? aggregateRemoteName
				: (namespacedRemoteName ?? mcpToolName);
	headers["X-Tedix-Tedi-Scopes"] = requiredTediMcpToolScope(delegatedToolName);
	headers["X-Tedix-Mcp-Delegated-Tool"] = delegatedToolName;
	// Operator-consent attestation. When this tedi
	// dispatch originates from a skill-workflow run that a human operator
	// started (run row createdBy "user:<descopeUserId>", carried on the
	// authenticated skill-runtime -> mcp hop), attach a gateway-attested
	// consent envelope on this internal service-binding hop — as a header
	// and in params._meta at the call stage. Tenant workflow code cannot author
	// either: the bridge builds its headers from host-side props, and this
	// block only fires on the trusted binding. The tedi runtime decides
	// what the attestation authorizes; the gateway only vouches for who
	// started the run. Prompt text claiming consent stays worthless.
	const consent = buildOperatorConsentHeader(ctx.callerIdentity);
	if (consent) {
		headers["X-Tedix-Operator-Consent"] = consent;
		console.log(
			`[MCP] operator-consent attached: run=${ctx.callerIdentity?.skillRunId} createdBy=${ctx.callerIdentity?.skillRunCreatedBy} tedi=${managedTediHost}`,
		);
	}
	const aggregateTediOrgId = readToolConfigExtension(
		config,
		"_aggregateTediOrgId",
	);
	const orgId =
		typeof aggregateTediOrgId === "string"
			? aggregateTediOrgId
			: (ctx.app.organizationId ?? ctx.callerIdentity?.organizationId);
	if (orgId) {
		headers["X-Tedix-Org-Id"] = orgId;
	}
	// The tedi applies this member's monthly credit cap to the turn's model
	// calls. Only the edge-verified person (or Home acting for them) counts.
	const actingMember = actingMemberSubject(ctx.callerIdentity);
	if (actingMember) headers["X-Tedix-Acting-User"] = actingMember;
}
