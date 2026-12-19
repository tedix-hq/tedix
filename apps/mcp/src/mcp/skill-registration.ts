import { retiredAliasOf } from "./retired-tool-alias-marker";
import type { ServerContext } from "./server-context";
import { registerSkillProtocolCatalog } from "./skill-protocol-catalog";
import { loadCachedSkillSnapshot } from "./skill-registration-snapshot";
import { registerSkillResources } from "./skill-resource-registration";
import {
	linkSkillsToTools,
	registerSkillTools,
} from "./skill-tool-registration";

/**
 * Register app-scoped skills as MCP tools + resources.
 * Progressive disclosure: list_skills returns summaries, read_skill returns full content.
 * Also registers skill:// resources for direct resource access.
 */
export async function registerAppSkills(agent: ServerContext): Promise<void> {
	if (!agent.appId || !agent.apiClient) return;

	const skillIndex = await loadCachedSkillSnapshot(agent);

	// Build UUID → toolId reverse map for human-readable tool names in skill frontmatter
	const uuidToToolId = new Map<string, string>();
	const toolIdToUuid = new Map<string, string>();
	for (const [toolId, tool] of agent.loadedTools) {
		// A retired alias shares its current row's id; skills name the current tool.
		if (retiredAliasOf(tool) !== undefined) continue;
		uuidToToolId.set(tool.id, toolId);
		toolIdToUuid.set(toolId, tool.id);
	}

	console.log(
		`[MCP] Registering ${skillIndex.size} app skill(s) (list_skills + read_skill + resources)`,
	);

	const protocolSkillPaths = await registerSkillProtocolCatalog(
		agent,
		skillIndex,
		uuidToToolId,
	);
	// Declaring the extension commits the server to both methods even when the
	// enumerable catalog is empty. Tool/resource conveniences remain absent.
	if (skillIndex.size === 0) return;

	registerSkillTools(
		agent,
		skillIndex,
		protocolSkillPaths,
		uuidToToolId,
		toolIdToUuid,
	);
	registerSkillResources(agent, skillIndex, protocolSkillPaths, uuidToToolId);
	linkSkillsToTools(agent, skillIndex, uuidToToolId);

	const toolLinkedCount = agent.toolSkillMap.size;
	console.log(
		`[MCP] Registered ${skillIndex.size} skill(s): list_skills + read_skill tools + ${skillIndex.size} resource(s) + ${toolLinkedCount} tool-linked skill(s)`,
	);
}
