import {
	type BoundedMcpList,
	collectBoundedMcpList,
} from "@tedix/mcp-shared/bounded-list";
import {
	FirstPartyMcpError,
	requestFirstPartyMcp,
} from "../../../lib/first-party-mcp";
import { ErrorCodes, createError } from "../../orpc";

export type McpTool = {
	name?: unknown;
	annotations?: { readOnlyHint?: unknown };
};

export type McpToolResult = {
	structuredContent?: unknown;
	content?: unknown;
	isError?: unknown;
	_meta?: unknown;
};

function mcpHost(mcpUrl: string, appSlug: string): string {
	return `${appSlug}.${new URL(mcpUrl).hostname}`;
}

export async function callDirectReadMcp(input: {
	context: {
		env: Partial<
			Pick<CloudflareEnv, "MCP_SERVICE" | "MCP_URL" | "PLATFORM_SERVICE_TOKEN">
		>;
	};
	organizationId: string;
	appSlug: string;
	actingUserId: string | undefined;
	method: string;
	params: Record<string, unknown>;
	timeoutMs?: number;
}): Promise<unknown> {
	const { MCP_SERVICE, MCP_URL, PLATFORM_SERVICE_TOKEN } = input.context.env;
	if (!MCP_SERVICE || !MCP_URL) {
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"MCP service is unavailable",
		);
	}
	let result: Record<string, unknown>;
	try {
		result = await requestFirstPartyMcp(
			{
				url: `${MCP_URL}/mcp`,
				fetch: (url, init) => MCP_SERVICE.fetch(url, init),
				clientName: "tedix-home-direct-read",
				timeoutMs: input.timeoutMs,
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": input.organizationId,
					"X-Tedix-Host": mcpHost(MCP_URL, input.appSlug),
					// The MCP edge still resolves scopes and credentials. This marker is
					// audit attribution only; it never expands the caller's scope.
					"X-Tedix-Kernel": "true",
					// The MCP edge grants this one narrow scope only after this route has
					// verified the live tool is declared read-only. It is required solely
					// to resolve the caller's own connected-app credential downstream.
					"X-Tedix-Tedi-Scopes": "connections.execute",
					...(input.actingUserId
						? { "X-Tedix-Acting-User": input.actingUserId }
						: {}),
					...(PLATFORM_SERVICE_TOKEN
						? { Authorization: `Bearer ${PLATFORM_SERVICE_TOKEN}` }
						: {}),
				},
			},
			input.method,
			input.params,
		);
	} catch (error) {
		if (!(error instanceof FirstPartyMcpError)) throw error;
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			error.kind === "http"
				? `MCP ${input.method} failed (${error.status})`
				: "MCP returned an invalid response",
		);
	}
	return result;
}

/**
 * Read an app's full live tool catalog under the shared pagination bounds.
 * Tedix's own MCP edge mints a cursor at 200 entries, so a single `tools/list`
 * page is a partial catalog on every aggregate surface.
 */
export function listLiveTools(input: {
	context: { env: CloudflareEnv };
	organizationId: string;
	appSlug: string;
	actingUserId: string | undefined;
}): Promise<BoundedMcpList<McpTool>> {
	return collectBoundedMcpList<McpTool>(async (cursor) => {
		const listed = (await callDirectReadMcp({
			...input,
			method: "tools/list",
			params: cursor === undefined ? {} : { cursor },
		})) as { tools?: McpTool[]; nextCursor?: unknown } | null;
		return { items: listed?.tools, nextCursor: listed?.nextCursor };
	});
}
