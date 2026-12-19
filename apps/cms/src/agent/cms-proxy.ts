import { callCmsRest } from "./cms-proxy-rest";
import { type CmsProxyContext, type ToolResult } from "./cms-proxy-runtime";
import { getCmsSiteOverview } from "./cms-proxy-site-overview";

/** Inspect installed tools without replacing a human's identity with site credentials. */
export const SANDBOX_FREE_CMS_PROXY_TOOLS = new Set([
	"configure_search",
	"get_site_overview",
	"content_list",
	"list_content_byline_entries",
	"list_calendar_entries",
	"list_content_authors",
]);

export async function callSandboxFreeCmsProxyTool(
	ctx: CmsProxyContext,
	toolName: string,
	args: Record<string, unknown>,
): Promise<ToolResult | null> {
	if (!SANDBOX_FREE_CMS_PROXY_TOOLS.has(toolName)) return null;
	if (toolName === "get_site_overview") return getCmsSiteOverview(ctx, args);
	return callCmsRest(ctx, toolName, args);
}
