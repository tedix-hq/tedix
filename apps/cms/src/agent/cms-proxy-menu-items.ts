import {
	buildCmsAuthHeaderCandidates,
	cmsAuthUnavailableToolResult,
	isJwt,
} from "./cms-proxy-auth";
import { executeCmsRestRequest } from "./cms-proxy-rest-request";
import {
	cmsApiBaseUrl,
	cmsDoFetch,
	cmsRestSuccessToolResult,
	restResultToToolResult,
	type CmsProxyContext,
	type ToolResult,
} from "./cms-proxy-runtime";
import { callTenantMcpTool } from "./cms-proxy-tenant-mcp";
import { hasTenantMcpCredential } from "./cms-proxy-tenant-mcp-credential";
import { unwrapCmsToolResult } from "./tool-result";

// ---------------------------------------------------------------------------
// menu_set_items uses the same atomic native handler on MCP and authenticated REST.
// Human callers keep their own actor; a tenant PAT must never replace that actor.
// ---------------------------------------------------------------------------

export async function menuSetItems(
	ctx: CmsProxyContext,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const name = args.name as string;
	const items = args.items as Array<Record<string, unknown>>;
	if (!name || !Array.isArray(items)) {
		return {
			content: [
				{ type: "text", text: "[CMS_ERROR] name and items[] are required" },
			],
			isError: true,
		};
	}

	const locale =
		typeof args.locale === "string" && args.locale.length > 0
			? args.locale
			: undefined;

	if (
		hasTenantMcpCredential(ctx) &&
		!ctx.humanAuthRequired &&
		!(ctx.forwardedAuth && isJwt(ctx.forwardedAuth))
	) {
		const result = await callTenantMcpTool(ctx, "menu_set_items", {
			name,
			...(locale ? { locale } : {}),
			items,
		});
		if (result.isError) return result;
		return cmsRestSuccessToolResult({
			success: true,
			data: unwrapCmsToolResult(result, "CMS native menu_set_items"),
		});
	}

	const authCandidates = buildCmsAuthHeaderCandidates(ctx);
	if (authCandidates.length === 0) return cmsAuthUnavailableToolResult(ctx);
	const path = `/menus/${encodeURIComponent(name)}/items`;
	const url = new URL(`${cmsApiBaseUrl(ctx)}${path}`);
	if (locale) url.searchParams.set("locale", locale);
	const result = await executeCmsRestRequest(
		authCandidates,
		cmsDoFetch(ctx),
		"PUT",
		url.toString(),
		{ items },
	);
	if (!result.ok) return restResultToToolResult("PUT", path, result);
	return cmsRestSuccessToolResult(result.json);
}
