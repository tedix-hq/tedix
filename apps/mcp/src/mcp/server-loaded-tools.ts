import { isPlatformAudienceTool } from "@tedix/mcp-shared/auth/tool-namespaces";
import { copyCatalogTool } from "./catalog-projection";
import { hasPlatformMcpScope } from "./handler-caller-scope";
import { isConfiguredCatalogTool } from "./registration/bootstrap";
import type { AppTool, CallerIdentity } from "./server-context";

/** Build the request's tool registry before catalog projection or dispatch. */
export function loadServerTools(
	loadedTools: Map<string, AppTool>,
	tools: readonly AppTool[],
	callerIdentity: CallerIdentity | undefined,
	allowSet: ReadonlySet<string> | null = null,
) {
	const grantAllowSet =
		callerIdentity?.allowedTools != null
			? new Set(callerIdentity.allowedTools)
			: null;
	const platformPrincipal =
		callerIdentity?.authType === "service" ||
		hasPlatformMcpScope(callerIdentity);
	// Count owners before applying caller filters. An opted-in name must identify
	// one hydrated row even when the other owner would not be exposed.
	const seenToolIds = new Set<string>();
	const duplicateToolIds = new Set<string>();
	for (const { toolId } of tools) {
		if (seenToolIds.has(toolId)) duplicateToolIds.add(toolId);
		else seenToolIds.add(toolId);
	}
	for (const tool of tools) {
		const duplicate = duplicateToolIds.has(tool.toolId);
		if (tool.config?.nativeDirect === true && duplicate) continue;
		if (
			tool.config?.transport === "catalog" &&
			(!isConfiguredCatalogTool(tool) || duplicate)
		)
			continue;
		if (allowSet && !allowSet.has(tool.toolId)) continue;
		if (grantAllowSet && !grantAllowSet.has(tool.toolId)) continue;
		if (!platformPrincipal && isPlatformAudienceTool(tool)) continue;
		loadedTools.set(tool.toolId, copyCatalogTool(tool));
	}
}
