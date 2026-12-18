import { createMcpServer } from "@tedix/mcp-shared/server";
import { registerAuthoringTools } from "./authoring-tools";
import { registerBuildTools } from "./build-tools";
import { registerSearchTools } from "./search-tools";
import { registerSiteTools } from "./site-tools";
import type { DocsToolContext } from "./tool-context";

export function buildDocsMcpServer(ctx: DocsToolContext) {
	const server = createMcpServer(
		{ name: "Tedix Docs MCP", version: "0.2.0" },
		{
			instructions:
				"Manage tenant Git-backed documentation. Builds create private immutable previews; publishing and rollback are separate admin-scoped release actions.",
		},
	);

	registerSiteTools(server, ctx);
	registerSearchTools(server, ctx);
	registerBuildTools(server, ctx);
	registerAuthoringTools(server, ctx);

	return server;
}
