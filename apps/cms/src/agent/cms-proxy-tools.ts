import type { McpServer } from "@tedix/mcp-shared/server";
import type { CmsProxyContext } from "./cms-proxy-runtime";
import {
	mediaUsageAdminTool,
	mediaUsageReadTool,
	operatorRestTool,
	proxyTool,
	siteTransferTool,
	type ProxyToolSpec,
} from "./cms-tool-factories";
import { SITE_TRANSFER_TOOL_SPECS } from "./cms-tools-site-transfer";
import { CONTENT_TOOL_SPECS } from "./cms-tools-content";
import { SCHEMA_TOOL_SPECS } from "./cms-tools-schema";
import { MEDIA_TOOL_SPECS } from "./cms-tools-media";
import { TAXONOMY_TOOL_SPECS } from "./cms-tools-taxonomy";
import { SITE_SETTINGS_TOOL_SPECS } from "./cms-tools-site-settings";

function registerProxyToolSpecs(
	server: McpServer,
	ctx: CmsProxyContext,
	specs: readonly ProxyToolSpec[],
): void {
	const factories = {
		proxy: proxyTool,
		operatorRest: operatorRestTool,
		mediaUsageAdmin: mediaUsageAdminTool,
		mediaUsageRead: mediaUsageReadTool,
		transfer: siteTransferTool,
	};
	for (const spec of specs) {
		const execute = spec.execute;
		const handler = execute
			? (args: Record<string, unknown>) => execute(ctx, args)
			: factories[spec.kind](ctx, spec.upstreamName ?? spec.name);
		server.registerTool(
			spec.name,
			{
				title: spec.title,
				description: spec.description,
				inputSchema: spec.input,
				outputSchema: spec.output,
				annotations: spec.annotations,
				...(spec.policy ? { _meta: { "com.tedix/policy": spec.policy } } : {}),
			},
			(input) => handler(input as Record<string, unknown>),
		);
	}
}

const CMS_PROXY_TOOL_SPECS: readonly ProxyToolSpec[] = [
	...SITE_TRANSFER_TOOL_SPECS,
	...CONTENT_TOOL_SPECS,
	...SCHEMA_TOOL_SPECS,
	...MEDIA_TOOL_SPECS,
	...TAXONOMY_TOOL_SPECS,
	...SITE_SETTINGS_TOOL_SPECS,
];

export function registerCmsProxyTools(
	server: McpServer,
	ctx: CmsProxyContext,
): void {
	registerProxyToolSpecs(server, ctx, CMS_PROXY_TOOL_SPECS);
}
