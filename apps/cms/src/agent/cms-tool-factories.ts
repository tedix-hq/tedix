import type * as z from "zod";
import { callCmsRest } from "./cms-proxy-rest";
import { callCmsTransferRest } from "./cms-proxy-transfer-rest";
import { callTenantMcpTool } from "./cms-proxy-tenant-mcp";
import { hasTenantMcpCredential } from "./cms-proxy-tenant-mcp-credential";
import type { CmsProxyContext, ToolResult } from "./cms-proxy-runtime";

export function proxyTool(
	ctx: CmsProxyContext,
	toolName: string,
): (args: Record<string, unknown>) => Promise<ToolResult> {
	return (args) => callCmsRest(ctx, toolName, args);
}

export function operatorRestTool(
	ctx: CmsProxyContext,
	toolName: string,
): (args: Record<string, unknown>) => Promise<ToolResult> {
	// The forwarded OAuth JWT is not an Emdash cookie session. Gate the trusted
	// service path on Site Builder's verified CMS maintenance authority instead.
	return (args) => {
		if (!ctx.mediaMaintenanceAuthorized) {
			return Promise.resolve({
				content: [{ type: "text", text: "[FORBIDDEN] Content admin required" }],
				isError: true,
			});
		}
		return callCmsRest(ctx, toolName, args);
	};
}

export function mediaUsageAdminTool(
	ctx: CmsProxyContext,
	toolName: string,
): (args: Record<string, unknown>) => Promise<ToolResult> {
	return (args) => {
		if (!ctx.isPlatformAdmin) {
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: "[FORBIDDEN] Platform admin required for media usage activation and indexing",
					},
				],
				isError: true,
			});
		}
		return callCmsRest(ctx, toolName, args);
	};
}

export function mediaUsageReadTool(
	ctx: CmsProxyContext,
	toolName: string,
): (args: Record<string, unknown>) => Promise<ToolResult> {
	return (args) => {
		if (
			(toolName === "media_usage_details" || args.includeUsage === true) &&
			!ctx.mediaMaintenanceAuthorized
		) {
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: "[FORBIDDEN] Content admin required for media usage reads",
					},
				],
				isError: true,
			});
		}
		return callCmsRest(ctx, toolName, args);
	};
}

/** A whole-site package includes drafts and media, so tenant membership alone is insufficient. */
export function siteTransferTool(
	ctx: CmsProxyContext,
	toolName: string,
): (args: Record<string, unknown>) => Promise<ToolResult> {
	return (args) => {
		if (!ctx.isPlatformAdmin) {
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: "[FORBIDDEN] Platform admin required for site transfer. The calling credential must carry platform:admin or a platform-admin role; ordinary MCP admin scopes do not qualify. Eligible humans can use tedix login --scope-profile platform-admin and explicitly approve Platform administration. Tedis require an existing platform_admin capability profile through trusted delegation.",
					},
				],
				isError: true,
			});
		}
		if (ctx.humanAuthRequired) return callCmsTransferRest(ctx, toolName, args);
		if (!hasTenantMcpCredential(ctx)) {
			return Promise.resolve({
				content: [
					{
						type: "text",
						text: "[UNAUTHORIZED] Site transfer requires an Emdash service PAT",
					},
				],
				isError: true,
			});
		}
		return callTenantMcpTool(ctx, toolName, args);
	};
}

export type ProxyToolSpec = {
	name: string;
	title: string;
	description?: string;
	input: z.ZodType;
	output?: z.ZodType;
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
	};
	/** Declared Tedix operational risk; new write tools must state it for the gateway catalog. */
	policy?:
		| { riskTier: "bounded_write"; blastRadius: "single_resource" | "tenant" }
		| { riskTier: "high_impact_write"; blastRadius: "tenant" };
	kind:
		| "proxy"
		| "operatorRest"
		| "mediaUsageAdmin"
		| "mediaUsageRead"
		| "transfer";
	upstreamName?: string;
	execute?: (
		ctx: CmsProxyContext,
		args: Record<string, unknown>,
	) => Promise<ToolResult>;
};
