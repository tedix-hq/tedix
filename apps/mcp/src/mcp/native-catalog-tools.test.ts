import { describe, expect, it } from "vite-plus/test";
import { compactCodeModeTools } from "../codemode-fast-paths";
import type { ResolvedApp } from "../resolution-types";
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

it("lists only exactly mapped read-only tools, and only for the kernel's direct reads", () => {
	const tool = (toolId: string, over: Record<string, unknown> = {}) => ({
		id: toolId,
		toolId,
		title: toolId,
		description: toolId,
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false },
		writeCapability: "read",
		enabled: true,
		toolTypeId: "mcp",
		config: { transport: "mcp", mcpToolName: toolId },
		...over,
	});
	const app = {
		app: { id: "app", slug: "fictional-docs", name: "Fictional Docs" },
		metadata: {
			mcpConfig: {
				authMode: "public",
				codeMode: true,
				toolScopes: {
					search_docs: ["mcp:content.read"],
					edit_docs: ["mcp:content.read"],
					write_scoped: ["mcp:content.write"],
					disabled_docs: ["mcp:content.read"],
					"*": ["mcp:content.read"],
				},
			},
		},
		tools: [
			tool("search_docs"),
			tool("unmapped_docs"),
			tool("write_scoped"),
			tool("disabled_docs", { enabled: false }),
			tool("edit_docs", {
				annotations: { readOnlyHint: false },
				writeCapability: "write",
			}),
		],
	} as unknown as ResolvedApp;
	const own = new Set(app.tools.map((row) => row.toolId));
	const names = (headers: Record<string, string>) =>
		compactCodeModeTools(app, new Headers(headers))
			.map((row) => String(row.name))
			.filter((name) => own.has(name));
	const service = { "x-tedix-auth-type": "service" };

	expect(names({ ...service, "x-tedix-auth-kernel": "true" })).toEqual([
		"search_docs",
	]);
	expect(names(service)).toEqual([]);
	expect(
		names({
			"x-tedix-auth-type": "oauth",
			"x-tedix-auth-scopes": "mcp:content.read",
		}),
	).toEqual([]);
});
