import type { McpServer } from "@tedix/mcp-shared/server";
import type { SiteBuilderToolContext } from "./tools-shared";
import { registerStarterApply } from "./tools-starter-apply";
import { registerStarterDiff } from "./tools-starter-diff";

export function registerStarterTools(
	server: McpServer,
	ctx: SiteBuilderToolContext,
): void {
	registerStarterDiff(server, ctx);
	registerStarterApply(server, ctx);
}
