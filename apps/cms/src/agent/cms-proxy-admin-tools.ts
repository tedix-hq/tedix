import { callCmsRest } from "./cms-proxy-rest";
import type { CmsProxyContext, ToolResult } from "./cms-proxy-runtime";
import { tenantMcpError } from "./cms-proxy-tenant-mcp-credential";

/** Native onboarding completion retains the actor and native administrator authorization. */
export async function completeExistingCmsSetup(
	ctx: CmsProxyContext,
): Promise<ToolResult> {
	if (!ctx.mediaMaintenanceAuthorized) {
		return tenantMcpError(
			"FORBIDDEN",
			"Content admin required for existing-site onboarding",
		);
	}
	return callCmsRest(ctx, "complete_existing_setup", {});
}

/** Fixed native plugin REST operations retain the actor; native handlers authorize and validate. */
export async function callCmsFormsTool(
	ctx: CmsProxyContext,
	toolName: string,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	if (!NATIVE_FORM_TOOL_NAMES.has(toolName))
		return tenantMcpError(
			"FORBIDDEN",
			"This native plugin operation is not exposed",
		);
	if (!ctx.mediaMaintenanceAuthorized)
		return tenantMcpError(
			"FORBIDDEN",
			"Content admin required for private Forms operations",
		);
	return callCmsRest(ctx, toolName, args);
}

const NATIVE_FORM_TOOL_NAMES: ReadonlySet<string> = new Set([
	"list_forms",
	"create_form",
	"update_form",
	"list_form_submissions",
	"get_form_submission",
]);
