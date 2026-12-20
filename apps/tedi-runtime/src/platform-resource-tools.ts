import type { createMcpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import type { AgentMcpTools } from "./mcp-mount";
import { jsonToolResult } from "./platform-tool-result";

export function registerResourceTools(
	server: ReturnType<typeof createMcpServer>,
	tools: AgentMcpTools,
): void {
	if (tools.readResource) {
		const readResource = tools.readResource;
		server.registerTool(
			"mcp_read_resource",
			{
				title: "mcp_read_resource",
				description:
					"Read any assigned MCP resource by server ID and URI. Use this to load skill:// resources for full instructions, follow cross-references inside a skill, or read templates (substitute {placeholders} first).",
				inputSchema: {
					server: z.string().min(1),
					uri: z.string().min(1),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await readResource(input)),
		);
	}

	if (tools.readDirectory) {
		const readDirectory = tools.readDirectory;
		server.registerTool(
			"mcp_directory_read",
			{
				title: "mcp_directory_read",
				description:
					"Read direct children of an assigned MCP directory resource by server ID and URI. Use this for skill:// directories when a server advertises directoryRead.",
				inputSchema: {
					server: z.string().min(1),
					uri: z.string().min(1),
					cursor: z.string().optional(),
				},
				annotations: { readOnlyHint: true },
			},
			async (input) => jsonToolResult(await readDirectory(input)),
		);
	}
}
