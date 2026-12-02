import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { McpServer } from "@tedix/mcp-shared/server";
import type { SiteBuilderToolContext } from "./tools-shared";

export type CmsMcpAuditEvent = {
	action: "mcp.tool.execute";
	actorId: string;
	actorType: "user" | "service" | "tedi" | "m2m" | "external_agent";
	metadata: Record<string, unknown>;
	organizationId: string;
	resourceId: string;
};

export async function recordCmsMcpAuditEvent(
	apiService: Fetcher,
	event: CmsMcpAuditEvent,
): Promise<void> {
	await callRpc(
		"audit/createEvent",
		{
			organizationId: event.organizationId,
			actorId: event.actorId,
			actorType: event.actorType,
			action: event.action,
			resourceType: "mcp_tool",
			resourceId: event.resourceId,
			metadata: { ...event.metadata, surface: "cms" },
		},
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(apiService),
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": event.organizationId,
			},
		},
	);
}

export function installCmsToolAudit(
	server: McpServer,
	record: SiteBuilderToolContext["recordMcpAuditEvent"],
): void {
	if (!record) return;
	const target = server as unknown as {
		registerTool: (...args: unknown[]) => unknown;
	};
	const registerTool = target.registerTool.bind(server);
	target.registerTool = (...args: unknown[]) => {
		const [name, options, handler] = args;
		if (typeof name !== "string" || typeof handler !== "function") {
			return registerTool(...args);
		}
		return registerTool(name, options, async (...handlerArgs: unknown[]) => {
			const startedAt = Date.now();
			let outcome: "error" | "success" = "error";
			let resultDigest: string | null = null;
			try {
				const result = await (handler as (...values: unknown[]) => unknown)(
					...handlerArgs,
				);
				try {
					const bytes = new TextEncoder().encode(
						(JSON.stringify(result) ?? "null").slice(0, 65_536),
					);
					const digest = await crypto.subtle.digest("SHA-256", bytes);
					resultDigest = Array.from(new Uint8Array(digest), (byte) =>
						byte.toString(16).padStart(2, "0"),
					).join("");
				} catch {
					resultDigest = null;
				}
				outcome = asRecord(result)?.isError === true ? "error" : "success";
				return result;
			} finally {
				try {
					await record({
						durationMs: Date.now() - startedAt,
						outcome,
						resultDigest,
						toolName: name,
					});
				} catch (error) {
					console.error("[cms-mcp] audit write failed", error);
				}
			}
		});
	};
}
