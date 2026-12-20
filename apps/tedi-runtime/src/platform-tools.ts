import { CRON_TOOL_DESCRIPTION, cronToolFields } from "./cron-tool-input";
import type { createMcpServer } from "@tedix/mcp-shared/server";
import type { AgentMcpTools } from "./mcp-mount";
import { jsonToolResult } from "./platform-tool-result";
import { registerDurableCodeTools } from "./platform-durable-code-tools";
import { registerTediTools } from "./platform-tedi-tools";
import { registerWorkspaceTools } from "./platform-workspace-tools";
import { registerResourceTools } from "./platform-resource-tools";

export function registerPlatformTools(
	server: ReturnType<typeof createMcpServer>,
	tools: AgentMcpTools,
	traceId?: string,
): void {
	registerDurableCodeTools(server, tools);
	registerTediTools(server, tools, traceId);
	registerWorkspaceTools(server, tools);
	registerResourceTools(server, tools);

	const cron = tools.cron;
	if (cron) {
		server.registerTool(
			"cron",
			{
				title: "cron",
				description: CRON_TOOL_DESCRIPTION,
				inputSchema: cronToolFields,
			},
			async (input) => jsonToolResult(await cron(input)),
		);
	}
}
