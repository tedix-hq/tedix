import type { DbClient } from "@tedix/db/client";
import { getCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { getCatalogAppById } from "@tedix/db/queries/catalog/get-app";
import { getToolsNeedingTest } from "@tedix/db/queries/catalog/tool-tests";
import {
	groupToolTestTargets,
	type ToolTestTarget,
} from "./tool-test-batching";

/** Minimal catalog data carried between workflow steps. */
export interface ToolTestCase {
	id: string;
	catalogAppId: string;
	toolName: string;
	description: string | null;
	inputSchema: Record<string, unknown> | null;
	mcpEndpoint: string;
	appName: string;
}

export async function loadToolTestCases(
	db: DbClient,
	explicitTargets: ToolTestTarget[] | undefined,
	backlogOptions: {
		limit: number;
		maxAgeHours: number;
		healthyAppsOnly: boolean;
	},
): Promise<ToolTestCase[]> {
	const targetGroups = explicitTargets?.length
		? groupToolTestTargets(explicitTargets)
		: [];
	const tools = targetGroups.length
		? (
				await Promise.all(
					targetGroups.map(async ({ catalogAppId, toolNames }) => {
						const requestedNames = new Set(toolNames);
						const appTools = await getCatalogMcpTools(db, catalogAppId, {
							toolNames,
						});
						return appTools.filter((tool) => requestedNames.has(tool.toolName));
					}),
				)
			).flat()
		: await getToolsNeedingTest(db, backlogOptions);

	const appsById = new Map<
		string,
		Awaited<ReturnType<typeof getCatalogAppById>>
	>();
	const toolsWithEndpoints: ToolTestCase[] = [];

	for (const tool of tools) {
		let app = appsById.get(tool.catalogAppId);
		if (app === undefined) {
			app = await getCatalogAppById(db, tool.catalogAppId);
			appsById.set(tool.catalogAppId, app);
		}
		if (app?.mcpEndpointNormalized) {
			toolsWithEndpoints.push({
				id: tool.id,
				catalogAppId: tool.catalogAppId,
				toolName: tool.toolName,
				description: tool.description,
				inputSchema: tool.inputSchema as Record<string, unknown> | null,
				mcpEndpoint: app.mcpEndpointNormalized,
				appName: app.name,
			});
		}
	}

	console.log(
		`[Tool Test] Found ${toolsWithEndpoints.length} tools to test ` +
			`(${tools.length} total, filtered for valid endpoints)`,
	);
	return toolsWithEndpoints;
}
