import type { CmsProxyContext, ToolResult } from "./cms-proxy-runtime";

export const EMDASH_DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export function tenantMcpError(code: string, message: string): ToolResult {
	return {
		content: [{ type: "text", text: `[${code}] ${message}` }],
		isError: true,
		_meta: { code },
	};
}

/** True when the context carries a credential the bearer-only tenant MCP endpoint accepts. */
export function hasTenantMcpCredential(ctx: CmsProxyContext): boolean {
	// The native endpoint is PAT-only. Human OAuth requests must keep their own
	// role and attribution through the assertion-aware REST adapter.
	if (ctx.humanAuthRequired) return false;
	return (
		ctx.serviceApiKey?.startsWith("ec_pat_") === true ||
		ctx.serviceApiKey?.startsWith("ec_oat_") === true
	);
}
