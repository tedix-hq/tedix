import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveServiceBinding } from "./service-binding";
import {
	readToolConfigExtension,
	readToolSite,
} from "./tool-config-extensions";

/** Only the first-party, site-bound CMS tool can supply a private browser destination. */
export function cmsDraftPreviewSite(
	env: CloudflareEnv | undefined,
	config: ToolConfig | null | undefined,
): string | undefined {
	if (
		!env?.CMS ||
		config?.transport !== "mcp" ||
		config.mcpToolName !== "content_preview_url" ||
		typeof config.mcpServerUrl !== "string" ||
		readToolConfigExtension(config, "tenantMcpEndpointRequired") === true ||
		resolveServiceBinding(config.mcpServerUrl, env) !== env.CMS
	)
		return;
	return readToolSite(config);
}
