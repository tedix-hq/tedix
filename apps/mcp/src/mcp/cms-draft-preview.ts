import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { DRAFT_PREVIEW_TOOL } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WORKSPACE_VIEWER_META_KEY } from "@tedix/auth/workspace-viewer-token";
import {
	CMS_DRAFT_PREVIEW_REQUEST_META_KEY,
	readCmsDraftPreview,
} from "@tedix/mcp-shared/tool-result";
import type { CallerIdentity } from "./caller-identity";
import type { RpcToolResult } from "./handler-types";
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
		config.mcpToolName !== DRAFT_PREVIEW_TOOL ||
		typeof config.mcpServerUrl !== "string" ||
		readToolConfigExtension(config, "tenantMcpEndpointRequired") === true ||
		resolveServiceBinding(config.mcpServerUrl, env) !== env.CMS
	)
		return;
	return readToolSite(config);
}

/**
 * The site of a draft preview that a tedi asked for from a workspace chat, to
 * be shown in that chat's Browser panel. The API decides whether the chat is
 * private; the link is withheld from the result either way.
 */
export function privateDraftPreviewSite(
	env: CloudflareEnv | undefined,
	config: ToolConfig | null | undefined,
	caller: CallerIdentity | null | undefined,
	requestMeta: Record<string, unknown> | undefined,
): string | undefined {
	if (
		caller?.authType !== "tedi" ||
		typeof requestMeta?.[CMS_DRAFT_PREVIEW_REQUEST_META_KEY] !== "string" ||
		typeof requestMeta[WORKSPACE_VIEWER_META_KEY] !== "string"
	)
		return;
	return cmsDraftPreviewSite(env, config);
}

/** Takes the signed link out of the result before anything else can read it. */
export function withholdDraftPreview(
	result: RpcToolResult,
	site: string,
): RpcToolResult {
	if (result.status >= 400) return result;
	const data = isRecord(result.data) ? result.data.data : undefined;
	const draftPreview = readCmsDraftPreview(
		isRecord(data) ? { ...data, site } : undefined,
	);
	if (!draftPreview)
		return {
			status: 502,
			data: { error: "The website returned no usable draft preview." },
		};
	return {
		...result,
		data: {
			success: true,
			// Still matches the tool's output schema, and opens nothing.
			data: {
				url: "/?_preview=withheld",
				expiresAt: draftPreview.expiresAt,
			},
		},
		draftPreview,
	};
}
