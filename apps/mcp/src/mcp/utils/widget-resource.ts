import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import {
	McpAppPermissionsSchema,
	type McpAppPermissions,
} from "@tedix/api-contract/schemas/widget";
import type { OpenAiWidgetCSP } from "../types";

export interface WidgetResourceUris {
	appsSdk: string;
	mcpApp: string;
}

export const WIDGET_MIME_TYPES = {
	APPS_SDK: "text/html+skybridge",
	MCP_APP: "text/html;profile=mcp-app",
} as const;

/** SEP-2549 freshness hint for static, deploy-versioned widget HTML. */
export const WIDGET_RESOURCE_CACHE_HINT = {
	ttlMs: 3_600_000,
	cacheScope: "public",
} as const;

export function buildResourceUris(
	appSlug: string,
	widgetRoute: string,
): WidgetResourceUris {
	const normalizedRoute = widgetRoute.replace(/^\//, "");

	// Hosts may reuse resource URIs across deploys, so keep them version-agnostic.
	return {
		appsSdk: `ui://widgets/apps-sdk/${appSlug}/${normalizedRoute}.html`,
		mcpApp: `ui://widgets/mcp-app/${appSlug}/${normalizedRoute}.html`,
	};
}

/** Use the deploy version to cache-bust configured output templates. */
export function getWidgetVersion(env: { GIT_SHA?: string }): string {
	const sha = env.GIT_SHA || "dev";
	return sha.slice(0, 8);
}

export function buildAppsSdkResourceMeta(
	tool: AppTool,
	csp: OpenAiWidgetCSP,
	widgetDomain: string,
): Record<string, unknown> {
	return {
		"openai/widgetDescription":
			tool.widgetDescription ?? tool.description ?? `Widget for ${tool.toolId}`,
		"openai/widgetPrefersBorder": tool.widgetPrefersBorder ?? true,
		"openai/widgetDomain": tool.widgetDomain ?? widgetDomain,
		"openai/widgetCSP": csp,
	};
}

/** MCP Apps puts security and rendering policy on the resource's `_meta.ui`. */
export function buildMcpAppResourceMeta(
	tool: Pick<
		AppTool,
		| "config"
		| "widgetDomain"
		| "widgetPrefersBorder"
		| "widgetDescription"
		| "description"
	> | null,
	csp: OpenAiWidgetCSP,
	widgetDomain: string,
	options?: { prefersBorder?: boolean; description?: string },
): Record<string, unknown> {
	const assetOrigin = tool?.widgetDomain ?? widgetDomain;
	const description =
		options?.description ?? tool?.widgetDescription ?? tool?.description;
	return {
		// ChatGPT requires one exact origin per view for app submission; other
		// hosts ignore the openai/* keys.
		"openai/widgetDomain": exactOrigin(assetOrigin),
		...(description ? { "openai/widgetDescription": description } : {}),
		ui: {
			csp: {
				baseUriDomains: [assetOrigin],
				connectDomains: csp.connect_domains,
				frameDomains: csp.frame_domains,
				resourceDomains: csp.resource_domains,
			},
			// ui.domain is host-specific; asset origins belong in CSP, not the sandbox origin.
			permissions: resolveMcpAppPermissions(tool?.config),
			prefersBorder:
				options?.prefersBorder ?? tool?.widgetPrefersBorder ?? true,
		},
		"mcpui.dev/ui-preferred-frame-size": ["100%", "420px"],
	};
}

/** A widget domain may carry a path; hosts want the bare origin. */
function exactOrigin(value: string): string {
	try {
		return new URL(value).origin;
	} catch {
		return value;
	}
}

/** Parse per-tool permissions without ever widening host authority. */
function resolveMcpAppPermissions(
	config: AppTool["config"] | undefined,
): McpAppPermissions {
	const parsed = McpAppPermissionsSchema.safeParse(
		config?.mcpAppPermissions ?? {},
	);
	return parsed.success ? parsed.data : {};
}
