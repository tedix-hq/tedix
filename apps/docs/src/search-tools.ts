import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import { searchPublicDocs } from "./ai-search";
import { getBuild } from "./registry";
import {
	ownedSite,
	runTool,
	schema,
	type DocsToolContext,
} from "./tool-context";

export function registerSearchTools(server: McpServer, ctx: DocsToolContext) {
	server.registerTool(
		"search_docs",
		{
			title: "Search Public Documentation",
			description:
				"Semantically search only the active immutable revision of a public Docs site and return source citations.",
			inputSchema: schema(
				z.object({
					siteId: z.string().uuid(),
					query: z.string().min(1).max(500),
					limit: z.number().int().min(1).max(20).default(8),
				}),
			),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({
			siteId,
			query,
			limit,
		}: {
			siteId: string;
			query: string;
			limit: number;
		}) =>
			runTool(ctx, "search_docs", async () => {
				const site = await ownedSite(ctx, siteId);
				if (!site.activeBuildId)
					throw new Error("Docs site has no active build");
				const build = await getBuild(ctx.env, site.activeBuildId);
				if (!build) throw new Error("Active Docs build not found");
				return searchPublicDocs(ctx.env, site, build, query, limit);
			}),
	);
}
