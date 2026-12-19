import {
	capServerInstructions,
	codeModeInstructionParts,
} from "./mcp/codemode-guidance";
import type { ResolvedApp } from "./resolution-types";

export function modernDiscoverInstructions(
	resolvedApp: ResolvedApp,
	connectionAppSlug: string,
	defaultOrganization?: string,
): string | undefined {
	const mcpConfig = resolvedApp.metadata?.mcpConfig;
	const configured =
		typeof mcpConfig?.serverInstructions === "string"
			? mcpConfig.serverInstructions.trim()
			: "";
	const codeMode =
		mcpConfig?.codeMode === true
			? codeModeInstructionParts(connectionAppSlug, defaultOrganization)
			: [];
	// Platform guidance first: the cap trims tenant text, not Code Mode rules.
	return capServerInstructions(
		[...codeMode, configured],
		"see the code tool description",
	).instructions;
}
