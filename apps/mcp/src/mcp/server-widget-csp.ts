/**
 * Widget CSP, theme payload and widget HTML fetching for an app's MCP server.
 *
 * @module @tedix/mcp/mcp/server-widget-csp
 */
import { mapAppBrandingToProfile } from "@tedix/api-contract/schemas/widget-theme";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { createMcpLogger } from "../log";
import type { CachedAppData } from "./app-context-cache";
import type { AppTool } from "./server-context";
import type { OpenAiWidgetCSP } from "./types";
import {
	buildWidgetThemePayload,
	createWidgetCSP,
	fetchWidgetHtml,
	type FetchWidgetOptions,
} from "./utils/widget";

const log = createMcpLogger("mcp.server_factory");

function toWss(url: string): string {
	return url.replace(/^https:/, "wss:");
}

function buildCoreCspDomains(env: {
	MCP_UI_URL: string;
	MCP_URL: string;
	API_URL: string;
	ENVIRONMENT?: string;
	PLATFORM_DOMAIN?: string;
}): { connectDomains: string[]; resourceDomains: string[] } {
	const isProd = env.ENVIRONMENT === "production";
	const domain = platformDomain(env);
	const allowDomain = (url: string) => !isProd || url.includes(domain);

	const widgetUrl = allowDomain(env.MCP_UI_URL) ? env.MCP_UI_URL : "";
	const mcpUrl = allowDomain(env.MCP_URL) ? env.MCP_URL : "";
	const apiUrl = allowDomain(env.API_URL) ? env.API_URL : "";

	if (isProd && (!widgetUrl || !mcpUrl || !apiUrl)) {
		console.warn(
			"[MCP] Core CSP domains filtered in production. Check MCP_UI_URL/MCP_URL/API_URL envs.",
		);
	}

	return {
		connectDomains: [
			widgetUrl,
			widgetUrl ? toWss(widgetUrl) : "",
			mcpUrl,
			mcpUrl ? toWss(mcpUrl) : "",
			apiUrl,
		].filter((domain): domain is string => Boolean(domain)),
		resourceDomains: [widgetUrl].filter((domain): domain is string =>
			Boolean(domain),
		),
	};
}

export async function buildCspForApp(
	cachedData: CachedAppData,
	tool: AppTool | undefined,
	env: CloudflareEnv,
): Promise<OpenAiWidgetCSP> {
	const coreCsp = buildCoreCspDomains(env);

	if (!cachedData.app.id) {
		return createWidgetCSP({
			connect_domains: coreCsp.connectDomains,
			resource_domains: coreCsp.resourceDomains,
		});
	}

	const connectDomains: string[] = [...coreCsp.connectDomains];
	const resourceDomains: string[] = [...coreCsp.resourceDomains];
	const frameDomains: string[] = [];
	const redirectDomains: string[] = [];

	const applyDomains = (
		domains: { domainType: string; domainUrl: string }[],
	) => {
		for (const domain of domains) {
			switch (domain.domainType) {
				case "connect":
					connectDomains.push(domain.domainUrl);
					break;
				case "frame":
					frameDomains.push(domain.domainUrl);
					break;
				case "redirect":
					redirectDomains.push(domain.domainUrl);
					break;
				case "resource":
					resourceDomains.push(domain.domainUrl);
					break;
				default:
					resourceDomains.push(domain.domainUrl);
					break;
			}
		}
	};

	// Source 1: mcpConfig.widgetCSP (inline config, always available)
	const widgetCSP = cachedData.metadata?.mcpConfig?.widgetCSP as
		| {
				connect_domains?: string[];
				resource_domains?: string[];
				frame_domains?: string[];
				redirect_domains?: string[];
		  }
		| undefined;
	if (widgetCSP) {
		connectDomains.push(...(widgetCSP.connect_domains ?? []));
		resourceDomains.push(...(widgetCSP.resource_domains ?? []));
		frameDomains.push(...(widgetCSP.frame_domains ?? []));
		redirectDomains.push(...(widgetCSP.redirect_domains ?? []));
	}

	// Source 2: Per-tool CSP domains (from app_tool_csp_domains)
	if (tool?.toolCspDomains?.length) {
		const toolDomains = tool.toolCspDomains
			.filter((d) => d.active !== false)
			.map((domain) => ({
				domainType: domain.domainType,
				domainUrl: domain.domainUrl,
			}));
		applyDomains(toolDomains);
	}

	return createWidgetCSP({
		connect_domains: [...new Set(connectDomains)],
		resource_domains: [...new Set(resourceDomains)],
		...(frameDomains.length > 0 && {
			frame_domains: [...new Set(frameDomains)],
		}),
		...(redirectDomains.length > 0 && {
			redirect_domains: [...new Set(redirectDomains)],
		}),
	});
}

// =============================================================================
// WIDGET HTML
// =============================================================================

export function buildThemePayload(cachedData: CachedAppData) {
	const branding = mapAppBrandingToProfile(cachedData.metadata?.branding);
	return buildWidgetThemePayload(
		{
			id: cachedData.app.id,
			slug: cachedData.app.slug,
			name: cachedData.app.name,
		},
		branding,
		cachedData.metadata?.widgetConfig as Record<string, JsonValue> | undefined,
	);
}

function humanizeSlug(slug: string): string {
	return slug
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

export async function fetchWidgetHtmlForApp(
	cachedData: CachedAppData,
	route: string,
	_description: string,
	env: CloudflareEnv,
	options?: Omit<FetchWidgetOptions, "theme">,
	appSlug = cachedData.app.slug,
): Promise<string> {
	const widgetUrl = env.MCP_UI_URL;
	const fullRoute = `/${appSlug}${route}`;
	const isCurrentApp = appSlug === cachedData.app.slug;
	const theme = isCurrentApp
		? buildThemePayload(cachedData)
		: buildWidgetThemePayload(
				{ id: appSlug, slug: appSlug, name: humanizeSlug(appSlug) },
				mapAppBrandingToProfile(undefined),
			);

	try {
		const html = await fetchWidgetHtml(widgetUrl, fullRoute, {
			...options,
			theme,
		});
		return html;
	} catch (error) {
		log.error("Failed to fetch widget", {
			event: "server_factory.widget_fetch_failed",
			appId: cachedData.app.id,
			appSlug,
			outcome: "unavailable",
			error,
		});
		return `<!DOCTYPE html>
<html><head><title>Error</title></head>
<body style="font-family: sans-serif; padding: 1rem;">
<h1>Widget Unavailable</h1>
<p>Failed to load widget from ${widgetUrl}${fullRoute}</p>
<p style="color: #666;">${error instanceof Error ? error.message : "Unknown error"}</p>
</body></html>`;
	}
}
