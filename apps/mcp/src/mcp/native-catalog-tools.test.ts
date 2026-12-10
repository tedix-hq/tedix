import { describe, expect, it } from "vite-plus/test";
import { withNativeCatalogTools } from "./native-catalog-tools";
import { evaluateMcpToolScopeAuthorization } from "./codemode-auth";
import { enforceNativeToolScopeGate } from "./tool-registration-policy";
import type { ServerContext } from "./server-context";

const gateway = { mcpConfig: { codeMode: true } };

describe("built-in native catalog pair", () => {
	it("requires mcp:catalog.read whatever the gateway's toolScopes say", () => {
		const [search] = withNativeCatalogTools([], "fictional-unified", gateway);
		const context = (scopes: string[]) =>
			({
				appMetadata: {
					mcpConfig: {
						codeMode: true,
						toolScopes: { "*": [], catalog: ["platform:admin"] },
					},
				},
				callerIdentity: { authType: "oauth", scopes },
			}) as unknown as Pick<ServerContext, "appMetadata" | "callerIdentity">;
		expect(
			evaluateMcpToolScopeAuthorization(
				context(["mcp:catalog.read"]),
				search!,
				"fictional",
			),
		).toEqual({ authorized: true });
		expect(
			evaluateMcpToolScopeAuthorization(
				context(["mcp:work.read"]),
				search!,
				"fictional",
			),
		).toMatchObject({
			authorized: false,
			requiredScopes: ["mcp:catalog.read"],
		});
		// Added after the edge gate, so native dispatch checks it itself.
		expect(
			enforceNativeToolScopeGate(context(["mcp:catalog.read"]), search!),
		).toBeNull();
		expect(
			enforceNativeToolScopeGate(context(["mcp:work.read"]), search!),
		).toMatchObject({
			isError: true,
			structuredContent: {
				error: "insufficient_scope",
				missing_scopes: ["mcp:catalog.read"],
			},
		});
	});
});
