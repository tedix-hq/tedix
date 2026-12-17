import { getApiClient } from "../lib/api-client";
import { isRetryableUpstreamError } from "../upstream";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	isModernMcpRequest,
} from "@tedix/mcp-shared/protocol";
import { clientSupportsTasks } from "@tedix/mcp-shared/tasks";
import { type ApprovalContext, type ApprovalTool } from "./governance";

/**
 * Is the destructive caller an agent (including a verified coding session),
 * or a modern client that declared the tasks extension?
 *
 * Stateless transports drop standalone server requests. Agent callers resolve
 * approvals through the synchronous-MRTR `input_required` round-trip.
 */
export function callerIsAgent(
	agent: ApprovalContext,
	extra: { _meta?: Record<string, unknown> } | undefined,
): boolean {
	const authType = agent.callerIdentity?.authType;
	if (
		authType === "tedi" ||
		authType === "service" ||
		authType === "external_agent"
	)
		return true;
	// Clients declaring the tasks extension can resolve approval round-trips.
	const meta = extra?._meta;
	if (!meta) return false;
	const caps = (meta as Record<string, unknown>)[
		MCP_CLIENT_CAPABILITIES_META_KEY
	];
	if (typeof caps !== "object" || caps === null) return false;
	return clientSupportsTasks(meta);
}

/**
 * One retry after a short pause for the API lookups behind a skill's
 * manifest approval. A single dropped request or overloaded database read
 * used to fail the whole run as "authorization unavailable".
 */
export async function retryOnceOnTransientFailure<T>(
	call: () => Promise<T>,
	delayMs = 250,
): Promise<T> {
	try {
		return await call();
	} catch (error) {
		const transportFailure =
			error instanceof DOMException &&
			(error.name === "TimeoutError" || error.name === "NetworkError");
		if (
			!transportFailure &&
			!isRetryableUpstreamError(error, { retryRateLimit: true })
		)
			throw error;
		await new Promise((resolve) => setTimeout(resolve, delayMs));
		return call();
	}
}

/**
 * Is the serving connection the modern (2026-07-28) revision? On a modern
 * connection `server.elicitInput()` is illegal (server→client requests are
 * removed — SEP-2260/2322), so the destructive gate MUST request approval via
 * the 2026-native `input_required` round-trip instead. Read from the request's
 * own `_meta` envelope (the transport requires it on every modern request).
 */
export function servingConnectionIsModern(
	extra: { _meta?: Record<string, unknown> } | undefined,
): boolean {
	return isModernMcpRequest(extra?._meta);
}

export function checkApprovalCaller(
	agent: ApprovalContext,
	tool: ApprovalTool,
): ApprovalContext {
	const selected = resolveMultiOrgToolTarget(agent, tool);
	if (selected) {
		// Bind every governance read, receipt and API assertion to the same target.
		agent = {
			...agent,
			app: agent.app
				? { ...agent.app, organizationId: selected.organizationId }
				: undefined,
			callerIdentity: agent.callerIdentity
				? {
						...agent.callerIdentity,
						organizationId: selected.organizationId,
						tediId: undefined,
					}
				: undefined,
			apiClient: getApiClient({
				serviceFetch: agent.env!.API_SERVICE,
				orgId: selected.organizationId,
			}),
		};
	}
	return agent;
}
