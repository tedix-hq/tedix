/**
 * Retired tool names that released clients still call. Each alias is a copy of
 * the current row under its old name: listings, tools/list and broad searches
 * omit it, while an exact-name search, describe or call still reaches it.
 * Calls keep the old name in execution records, so the 30-day call table shows
 * when an alias can be deleted from this map.
 */

import type { AppTool } from "./server-context";

const RETIRED_TOOL_ALIASES: Readonly<
	Record<string, { current: string; endpoint: string }>
> = {
	// The Work board used these `_item_` names until it adopted the tedi
	// aggregate's names (Work 6181b0a0 for evidence, c23be947 for Attempts).
	submit_work_item_evidence: {
		current: "submit_work_evidence",
		endpoint: "workItems/submitEvidence",
	},
	list_work_item_evidence: {
		current: "list_work_evidence",
		endpoint: "workItems/listEvidence",
	},
	start_work_item_attempt: {
		current: "start_work_attempt",
		endpoint: "workItems/startAttempt",
	},
	heartbeat_work_item_attempt: {
		current: "heartbeat_work_attempt",
		endpoint: "workItems/heartbeatAttempt",
	},
	settle_work_item_attempt: {
		current: "settle_work_attempt",
		endpoint: "workItems/settleAttempt",
	},
	// The Work board kept the generated plural name after the CLI moved to
	// wait_work_item (Work 56c5606c); older CLIs and lane prompts call it.
	wait_work_items: {
		current: "wait_work_item",
		endpoint: "workItems/wait",
	},
	// The Work board kept the generated name after dispatchers moved to
	// list_work_queue_readiness (Work e67d345a).
	list_readiness_projection: {
		current: "list_work_queue_readiness",
		endpoint: "workItems/listReadinessProjection",
	},
	// Stored skill workflows call the work app's pre-851d492a1d comment name
	// (github-workflow-runs-report failed on it, Work 3e95d5e9).
	add_comment: {
		current: "add_work_item_comment",
		endpoint: "workItems/addComment",
	},
};

const RETIRED_ALIAS_OF = "_retiredAliasOf";

/** The current tool id a hidden alias row stands for. */
export function retiredAliasOf(tool: {
	config?: Record<string, unknown> | null;
}): string | undefined {
	const current = tool.config?.[RETIRED_ALIAS_OF];
	return typeof current === "string" ? current : undefined;
}

/**
 * Append a hidden alias for each current row a retired name maps to. Tedi
 * aggregate rows never carried the old names, and a registry that still holds
 * the old row (before the API sync renames it) gets no alias.
 */
export function withRetiredToolAliases(tools: AppTool[]): AppTool[] {
	const ids = new Set(tools.map((tool) => tool.toolId));
	const aliases: AppTool[] = [];
	for (const tool of tools) {
		if (tool.config?._aggregateTediSlug !== undefined) continue;
		for (const [retired, { current, endpoint }] of Object.entries(
			RETIRED_TOOL_ALIASES,
		)) {
			if (tool.config?.endpoint !== endpoint || !tool.toolId.endsWith(current))
				continue;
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
