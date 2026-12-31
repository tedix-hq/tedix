import type { ToolAuthShape } from "@tedix/mcp-shared/auth/tool-auth-shape";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveTediProfileAuth } from "../tedi-profile-auth";
import type { CallerIdentity } from "./caller-identity";
import { evaluateMcpToolScopeAuthorization } from "./codemode-auth";
import type { ServerContext } from "./server-context";

/**
 * The caller an approved tedi call runs as: that tedi, with the scopes it
 * asked under that it still holds today. Returns a reason when it may no
 * longer make the call, so an approval never widens a tedi's access.
 */
export async function restoreApprovedTedi(
	agent: Pick<ServerContext, "env" | "appMetadata">,
	tool: ToolAuthShape,
	stored: { tediId: string; scopes: string[] },
	organizationId: string,
	args: unknown,
): Promise<{ caller: CallerIdentity } | { refusal: string }> {
	const live = await resolveTediProfileAuth(agent.env, stored.tediId);
	if (live.status === "unavailable")
		return { refusal: "The requesting tedi could not be checked." };
	if (
		live.status !== "active" ||
		live.orgId !== organizationId ||
		// Set only while the tedi itself is active and not archived.
		!live.selfSkillTediSlug
	)
		return { refusal: "The requesting tedi is no longer active." };
	const caller: CallerIdentity = {
		authType: "tedi",
		tediId: stored.tediId,
		organizationId,
		selfSkillTediSlug: live.selfSkillTediSlug,
		scopes: stored.scopes.filter((scope) => hasScope(live.scopes, scope)),
		...(live.mcpEndpoints ? { mcpEndpoints: live.mcpEndpoints } : {}),
	};
	return evaluateMcpToolScopeAuthorization(
		{ appMetadata: agent.appMetadata, callerIdentity: caller },
		tool,
		resolveMcpToolNamespace(
			tool,
			agent.appMetadata?.mcpConfig?.codeModeNamespaces,
		),
		{ toolCall: { arguments: args } },
	).authorized
		? { caller }
		: { refusal: "The requesting tedi no longer has access to this tool." };
}
