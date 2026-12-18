import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import type { BaseContext } from "../../orpc";

/** Records the starter for gateway operator-consent checks on workflow calls. */
export function skillRunCreatedBy(context: BaseContext): string {
	return context.authType === "user" && context.user?.sub
		? `user:${context.user.sub}`
		: context.gatewayEndUserId
			? `user:${context.gatewayEndUserId}`
			: context.externalAgentPrincipalId
				? `agent:${context.externalAgentPrincipalId}`
				: context.tediId
					? `tedi:${context.tediId}`
					: (context.authType ?? "unknown");
}

// The MCP edge forwards this turn binding on the trusted Worker-to-Worker hop.
// It is attribution only; analytics still requires matching injection and
// tool completion events before reporting verified retrieved→used.
export function skillRunOriginTediRunId(
	context: BaseContext,
	tediId: string,
): string | null {
	const claimedOrigin = context.headers.get("X-Tedix-Kernel-Run-Id");
	return isServiceBinding(context.headers) &&
		context.tediId === tediId &&
		context.headers
			.get("X-Tedix-Mcp-Tool-Id")
			?.endsWith("run_skill_workflow") &&
		claimedOrigin &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
			claimedOrigin,
		)
		? claimedOrigin
		: null;
}
