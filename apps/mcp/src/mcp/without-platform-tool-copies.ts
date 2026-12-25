import { PLATFORM_OPERATOR_ADMIN_APP_SLUG } from "./platform-operator-aggregation";
import type { AppTool } from "./server-context";

/** The key two rows share when they are one platform operation under one name. */
function platformToolKey(tool: AppTool): string | undefined {
	const endpoint = tool.config?.endpoint;
	if (tool.toolTypeId !== "rpc" || typeof endpoint !== "string")
		return undefined;
	const separator = tool.toolId.indexOf("__");
	const name =
		separator < 0 ? tool.toolId : tool.toolId.slice(separator + "__".length);
	return `${endpoint} ${name}`;
}

/**
 * Leave out a gateway's own rows that copy a platform tool it also mounts from
 * the admin app. Both rows run the same endpoint under the same Code Mode name,
 * so keeping both makes Code Mode hide the tool as a collision. The mounted row
 * stays because the platform sync renames and updates it. Rows of different
 * endpoints are never matched: those are real collisions. The row a request
 * calls by name is kept, so direct callers of the copy keep working.
 */
export function withoutPlatformToolCopies(
	own: AppTool[],
	mounted: readonly AppTool[],
	requestedToolName: string | undefined,
): AppTool[] {
	const platform = new Set<string>();
	for (const tool of mounted) {
		if (
			tool.config?._sourceAppSlug !== PLATFORM_OPERATOR_ADMIN_APP_SLUG ||
			tool.config._aggregateNamespace !== undefined
		)
			continue;
		const key = platformToolKey(tool);
		if (key) platform.add(key);
	}
	if (platform.size === 0) return own;
	return own.filter((tool) => {
		if (tool.toolId === requestedToolName) return true;
		const key = platformToolKey(tool);
		return key === undefined || !platform.has(key);
	});
}
