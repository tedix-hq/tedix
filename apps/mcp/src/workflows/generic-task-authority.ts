import { isRecord } from "@tedix/api-contract/utils/is-record";
import { callApiRpc } from "../lib/rpc";
import type { CapturedCaller } from "../mcp/generic-task-store";

const AUTHORITY_RECHECK_TIMEOUT_MS = 10_000;

/**
 * Exact API procedure capabilities a detached generic task may exercise.
 *
 * This is deliberately code-owned instead of persisted in `mcp_tasks` or read
 * from D1 tool config: caller scopes describe ingress authority, not the MCP
 * Worker's authority to invoke apps/api. Adding an endpoint here is therefore
 * a security-boundary change with source review and tests. Unknown endpoints
 * receive no delegated scope and remain fail-closed at the API guard.
 */
const GENERIC_TASK_ENDPOINT_SCOPES: Readonly<
	Record<string, readonly string[]>
> = {
	"kernelRuntime/readRunSet": ["tedis:read"],
};

/**
 * Replay caller identity over the service binding. The acting-user and tedi
 * headers are mutually exclusive so apps/api resolves the right credentials.
 * The service binding establishes trust; no bearer is replayed.
 */
export function replayHeaders(
	orgId: string,
	caller: CapturedCaller | undefined,
	endpoint: string,
): Record<string, string> {
	const headers: Record<string, string> = {
		"X-Tedix-Org-Id": orgId,
	};
	headers["X-Service-Binding"] = "true";
	const tediId = caller?.tediId;
	if (tediId) {
		headers["X-Tedix-Tedi-Id"] = tediId;
	} else if (caller?.userId) {
		headers["X-Tedix-Acting-User"] = caller.userId;
	}
	if (caller?.kernel === true) headers["X-Tedix-Kernel"] = "true";
	if (caller?.connectionLabel) {
		headers["X-Tedix-Connection-Label"] = caller.connectionLabel;
	}
	const endpointScopes = GENERIC_TASK_ENDPOINT_SCOPES[endpoint];
	if (endpointScopes?.length) {
		headers["X-Tedix-Tedi-Scopes"] = endpointScopes.join(" ");
	}
	return headers;
}

/**
 * Re-check a non-tedi acting user's active membership over the service binding.
 * Return false only after ruling out membership. If the check fails or cannot
 * finish, return null and leave the authoritative decision to apps/api.
 */
export async function confirmActiveMembership(
	env: CloudflareEnv,
	orgId: string,
	caller: CapturedCaller,
): Promise<boolean | null> {
	const userId = caller.userId;
	if (!userId) return null;
	try {
		const LIMIT = 100;
		// Bound the scan so a pathologically large org cannot stall dispatch.
		const MAX_MEMBER_PAGES = 50;
		for (
			let page = 0, offset = 0;
			page < MAX_MEMBER_PAGES;
			page++, offset += LIMIT
		) {
			const { data: payload, status } = await callApiRpc(
				env,
				"members/listMembers",
				{
					organizationId: orgId,
					status: "active",
					limit: LIMIT,
					offset,
				},
				{
					headers: replayHeaders(orgId, caller, "members/listMembers"),
					timeoutMs: AUTHORITY_RECHECK_TIMEOUT_MS,
				},
			);
			if (status >= 400) return null;
			const members = isRecord(payload) ? payload.data : undefined;
			if (!Array.isArray(members)) return null;
			const found = members.some(
				(m) =>
					isRecord(m) &&
					m.descopeUserId === userId &&
					(m.status === "active" || m.status == null),
			);
			if (found) return true;
			// A miss only rules out membership once the active set is exhausted.
			const pagination =
				isRecord(payload) && isRecord(payload.pagination)
					? payload.pagination
					: undefined;
			const hasMore =
				pagination && typeof pagination.hasMore === "boolean"
					? pagination.hasMore
					: members.length === LIMIT;
			if (!hasMore) return false;
		}
		return null;
	} catch {
		return null;
	}
}
