import { RETIRED_MEMORY_TOOL_ALIASES } from "./retired-memory-tool-aliases";
import { RETIRED_OS_TOOL_ALIASES } from "./retired-os-tool-aliases";
import { RETIRED_PLATFORM_TOOL_ALIASES } from "./retired-platform-tool-aliases";
import { RETIRED_ALIAS_OF } from "./retired-tool-alias-marker";
import { RETIRED_WORK_TOOL_ALIASES } from "./retired-work-tool-aliases";
import type { AppTool } from "./server-context";

const ALIASES_BY_ENDPOINT = Map.groupBy(
	Object.entries({
		...RETIRED_PLATFORM_TOOL_ALIASES,
		...RETIRED_OS_TOOL_ALIASES,
		...RETIRED_MEMORY_TOOL_ALIASES,
		...RETIRED_WORK_TOOL_ALIASES,
	}),
	([, { endpoint }]): string => endpoint,
);

/**
 * Append a hidden alias for each current row a retired name maps to. Listings
 * and broad searches omit these aliases; exact-name searches, describes and
 * calls still reach them. Calls keep the old name in execution records, so the
 * 30-day call table shows when an alias can be deleted.
 *
 * Tedi aggregate rows never carried the old names, and a registry that still
 * holds the old row (before the API sync renames it) gets no alias.
 */
/**
 * The released CLI describes and calls these rows by name and checks their
 * endpoint, so the rows stay. They leave listings as hidden aliases of the
 * canonical listing tool.
 */
const CLI_PROJECTION_LISTING_TWINS: Record<string, string> = {
	list_work_attempt_cli_rows: "list_work_item_attempts",
	list_work_event_cli_rows: "list_work_item_events",
	list_work_evidence_cli_rows: "list_work_evidence",
};

function hideCliProjectionRow(tool: AppTool): AppTool {
	for (const [name, twin] of Object.entries(CLI_PROJECTION_LISTING_TWINS)) {
		if (tool.toolId !== name && !tool.toolId.endsWith(`__${name}`)) continue;
		const prefix = tool.toolId.slice(0, -name.length);
		return {
			...tool,
			config: { ...tool.config, [RETIRED_ALIAS_OF]: `${prefix}${twin}` },
		};
	}
	return tool;
}

export function withRetiredToolAliases(input: AppTool[]): AppTool[] {
	const tools = input.map(hideCliProjectionRow);
	const ids = new Set(tools.map((tool) => tool.toolId));
	const aliases: AppTool[] = [];
	for (const tool of tools) {
		if (tool.config?._aggregateTediSlug !== undefined) continue;
		const endpoint = tool.config?.endpoint;
		if (typeof endpoint !== "string") continue;
		for (const [retired, { current }] of ALIASES_BY_ENDPOINT.get(endpoint) ??
			[]) {
			if (!tool.toolId.endsWith(current)) continue;
			const prefix = tool.toolId.slice(0, -current.length);
			if (prefix && !prefix.endsWith("__")) continue;
			const toolId = `${prefix}${retired}`;
			if (ids.has(toolId)) continue;
			ids.add(toolId);
			aliases.push({
				...tool,
				toolId,
				title: tool.title === tool.toolId ? toolId : tool.title,
				config: { ...tool.config, [RETIRED_ALIAS_OF]: tool.toolId },
			});
		}
	}
	return aliases.length > 0 ? [...tools, ...aliases] : tools;
}
