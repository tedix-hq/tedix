import { MonitorPlay } from "@phosphor-icons/react";
import type { App } from "@tedix/api-contract/schemas/app";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import type { ReactNode } from "react";
import { Component } from "react";
import { Card, CardContent } from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolveSurfaceTenant } from "@tedix/tenant-directory";
import { resolveOsPlatformDomain } from "@/shared/os-tenant";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Default widget host origin. apps/mcp resolves
 * `app.metadata.mcpConfig.widgetDomain ?? env.MCP_UI_URL`
 * (apps/mcp/src/mcp/server-factory.ts); production MCP_UI_URL is
 * https://mcp-ui.tedix.dev (apps/mcp/wrangler.jsonc).
 */
export const DEFAULT_WIDGET_ORIGIN = "https://mcp-ui.tedix.dev";

/**
 * The preview URL embeds the layout spec in the query string; apps/mcp caps
 * the embeddable JSON at 8000 chars (preview-widget.ts).
 */
const MAX_EMBEDDABLE_SPEC_CHARS = 8000;

export const DEFAULT_WIDGET_FRAME_HEIGHT = 420;

/** `scripts/lib/local-apps.ts` writes it into the built page at every start. */
const localMcpPort = () =>
	(typeof document !== "undefined" &&
		document.documentElement.dataset.localMcpPort) ||
	"3000";

/**
 * Local evaluation uses the launcher's MCP port; Cloud apps use the platform
 * domain this OS host runs under, and custom domains keep their own hostname.
 * This is a connection target, not an OS route.
 */
export function mcpEndpointHost(
	app: Pick<App, "slug" | "customMcpDomain">,
	osHostname = typeof window === "undefined" ? "" : window.location.hostname,
): string {
	if (app.customMcpDomain) return app.customMcpDomain;
	if (
		resolveSurfaceTenant(osHostname, { expectedSurface: "os" }).kind === "local"
	) {
		return `${app.slug}.localhost:${localMcpPort()}`;
	}
	return `${app.slug}.mcp.${resolveOsPlatformDomain(osHostname)}`;
}

export function mcpEndpointUrl(
	app: Pick<App, "slug" | "customMcpDomain">,
	osHostname = typeof window === "undefined" ? "" : window.location.hostname,
): string {
	const host = mcpEndpointHost(app, osHostname);
	return `${!app.customMcpDomain && host.endsWith(`.localhost:${localMcpPort()}`) ? "http" : "https"}://${host}/mcp`;
}

export function widgetOrigin(app: App): string {
	const domain = app.metadata?.mcpConfig?.widgetDomain;
	return typeof domain === "string" && domain.length > 0
		? domain
		: DEFAULT_WIDGET_ORIGIN;
}

/**
 * Durable layout spec on the tool row (config.layoutSpec, object or JSON
 * string). Mirrors apps/mcp/src/mcp/utils/render-widget.ts getToolLayoutSpec.
 */
export function getToolLayoutSpec(
	tool: AppTool,
): Record<string, unknown> | null {
	const config = isRecord(tool.config) ? tool.config : null;
	const layoutSpec = config?.layoutSpec;
	if (isRecord(layoutSpec)) return layoutSpec;
	if (typeof layoutSpec === "string") {
		try {
			const parsed: unknown = JSON.parse(layoutSpec);
			if (isRecord(parsed)) return parsed;
		} catch {
			// Malformed stored spec — treat as no spec; the MCP edge does the same.
		}
	}
	return null;
}

/**
 * The renderable-widget predicate — mirrors isRenderWidgetTool
 * (apps/mcp/src/mcp/utils/render-widget.ts).
 */
export function isWidgetTool(tool: AppTool): boolean {
	return tool.widgetKey === "render" || getToolLayoutSpec(tool) !== null;
}

/** Mirrors getToolLayoutId: config.layoutId falls back to the tool name. */
export function getToolLayoutId(tool: AppTool): string {
	const config = isRecord(tool.config) ? tool.config : null;
	const layoutId = config?.layoutId;
	return typeof layoutId === "string" && layoutId.trim().length > 0
		? layoutId
		: tool.toolId;
}

/**
 * The MCP Apps resource identifier the host bridge reads via resources/read
 * (apps/mcp/src/mcp/utils/widget-resource.ts buildResourceUris).
 */
export function widgetResourceUri(appSlug: string, tool: AppTool): string {
	return `ui://widgets/mcp-app/${appSlug}/r/${getToolLayoutId(tool)}.html`;
}

/** Anonymous preview URL with JSON encoded as UTF-8 bytes before base64.
 * Returns null when no client-readable spec exists or it exceeds the URL limit.
 */
export function buildWidgetPreviewUrl(
	origin: string,
	appSlug: string,
	tool: AppTool,
): string | null {
	const spec = getToolLayoutSpec(tool);
	if (!spec) return null;
	const specJson = JSON.stringify(spec);
	if (specJson.length > MAX_EMBEDDABLE_SPEC_CHARS) return null;
	let specBinary = "";
	for (const byte of new TextEncoder().encode(specJson)) {
		specBinary += String.fromCharCode(byte);
	}
	return `${origin}/${appSlug}/r/preview?spec=${encodeURIComponent(btoa(specBinary))}`;
}

/** Preferred frame height clamp per the MCP Apps host contract (160-900). */
function clampWidgetFrameHeight(px: number): number {
	return Math.min(900, Math.max(160, Math.round(px)));
}

/**
 * Direct iframe onto the widget host's anonymous preview route. Sandbox per
 * the MCP Apps host contract: allow-scripts WITHOUT allow-same-origin, so the
 * guest runs with an opaque origin and can never read OS cookies or DOM.
 * Widget HTML is never inlined into or proxied through the OS origin. The
 * containing Card supplies the brief's hairline panel treatment; the iframe
 * itself keeps its exact sandbox semantics.
 */
export function WidgetPreviewFrame({
	url,
	title,
	height = DEFAULT_WIDGET_FRAME_HEIGHT,
}: {
	url: string;
	title: string;
	height?: number;
}) {
	return (
		<Card size="sm" className="gap-0 overflow-hidden py-0">
			<iframe
				className="block w-full border-0"
				src={url}
				title={title}
				sandbox="allow-scripts"
				referrerPolicy="no-referrer"
				loading="lazy"
				style={{ height: `${clampWidgetFrameHeight(height)}px` }}
			/>
		</Card>
	);
}

/**
 * Honest degraded state for a ui:// widget whose live session-gated mount is
 * unavailable (the MCP Apps renderer failed and no anonymous preview exists).
 * Per the host contract, broken mounts degrade to a native panel that keeps
 * the structured evidence — here, the exact resource identifier — instead of
 * a blank loader shell (docs/engineering/mcp/apps.md, Ship Checklist 9-10).
 */
export function WidgetHostOnlyPanel({ resourceUri }: { resourceUri: string }) {
	return (
		<Card className="border-dashed">
			<CardContent className="flex items-start gap-4">
				<span className="flex size-11 shrink-0 items-center justify-center rounded-lg border border-kumo-hairline bg-kumo-elevated text-kumo-subtle">
					<MonitorPlay size={18} />
				</span>
				<div className="min-w-0">
					<Text
						as="strong"
						role="body"
						weight="medium"
						className="mt-0.5 block tracking-[-0.2px]"
					>
						Live widget rendering is unavailable
					</Text>
					<Text
						as="p"
						role="body"
						tone="secondary"
						className="mt-1.5 mb-0 max-w-xl leading-relaxed tracking-[-0.1px]"
					>
						The session-gated MCP Apps mount for this widget failed, so it is
						contained here without breaking the rest of the page. Resource:{" "}
						<Text
							as="code"
							role="label"
							className="inline-block break-all rounded-md border border-kumo-hairline bg-kumo-fill px-1.5 py-px"
						>
							{resourceUri}
						</Text>
					</Text>
				</div>
			</CardContent>
		</Card>
	);
}

interface WidgetFrameBoundaryProps {
	/** Rendered in place of the children after a renderer failure. */
	fallback: ReactNode;
	children: ReactNode;
}

interface WidgetFrameBoundaryState {
	failed: boolean;
}

/**
 * Per-widget containment per the MCP Apps host contract: a renderer failure
 * affects only its own mount (docs/engineering/mcp/apps.md, Host Architecture / Ship
 * Checklist 10). One broken widget degrades to its fallback while every other
 * row on the page stays healthy.
 */
export class WidgetFrameBoundary extends Component<
	WidgetFrameBoundaryProps,
	WidgetFrameBoundaryState
> {
	override state: WidgetFrameBoundaryState = { failed: false };

	static getDerivedStateFromError(): WidgetFrameBoundaryState {
		return { failed: true };
	}

	override render(): ReactNode {
		return this.state.failed ? this.props.fallback : this.props.children;
	}
}
