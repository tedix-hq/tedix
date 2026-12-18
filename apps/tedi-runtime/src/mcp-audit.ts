import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import type { TediMcpAuditEvent } from "./mcp-mount";

const DIRECT_MCP_AUDIT_TIMEOUT_MS = 3000;

export async function recordDirectMcpAuditEvent(
	apiService: Fetcher,
	organizationId: string,
	tediId: string,
	event: TediMcpAuditEvent,
): Promise<void> {
	await callRpc(
		"audit/createEvent",
		{
			organizationId,
			actorId: event.actorId,
			actorType: event.actorType === "client" ? "m2m" : event.actorType,
			action: event.action,
			resourceType: "mcp_tool",
			resourceId: event.resourceId,
			metadata: { ...event.metadata, surface: "direct_tedi", tediId },
		},
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(apiService),
			timeoutMs: DIRECT_MCP_AUDIT_TIMEOUT_MS,
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": organizationId,
				"X-Tedix-Tedi-Id": tediId,
			},
		},
	);
}
