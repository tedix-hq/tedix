import { MCP_STRUCTURED_CALL_META_KEY } from "@tedix/api-contract/schemas/mcp-native-transport";
import { sidebarAppConfig } from "./sidebar-app";

/** Outer Code Mode auth describes the app, not the union of inner tools.
 * Inner capability checks request additional access only when needed. Like the
 * edge gate, an omitted mode is authenticated, policy mode needs no outer scope,
 * and a hybrid app that scopes `code` itself admits no anonymous call.
 */
export function codeModeSecurityMeta(
	config: Record<string, unknown> | null | undefined,
): {
	securitySchemes: Array<{ type: string; scopes?: string[] }>;
} {
	const mode = config?.authMode ?? "authenticated";
	const toolScopes = config?.toolScopes as Record<string, string[]> | undefined;
	const scopes =
		config?.enforcePolicies === true ? undefined : toolScopes?.code;
	const oauth = {
		type: "oauth2",
		...(scopes?.length ? { scopes } : {}),
	};
	return {
		securitySchemes:
			mode === "public"
				? [{ type: "noauth" }]
				: mode === "hybrid" && !scopes?.length
					? [{ type: "noauth" }, oauth]
					: [oauth],
	};
}

export function codeModeToolMeta(
	config: Record<string, unknown> | null | undefined,
) {
	return {
		...codeModeSecurityMeta(config),
		[MCP_STRUCTURED_CALL_META_KEY]: { version: 1 },
		...(sidebarAppConfig(config)
			? { ui: { visibility: ["model", "app"] } }
			: {}),
	};
}
