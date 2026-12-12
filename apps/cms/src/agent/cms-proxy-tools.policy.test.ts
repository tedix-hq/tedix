import { expect, it } from "vite-plus/test";
import type { McpServer } from "@tedix/mcp-shared/server";
import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { registerCmsProxyTools } from "./cms-proxy-tools";
it("declares Tedix risk policy on the native section write tools", () => {
	const meta = new Map<string, unknown>();
	const server = {
		registerTool(name: string, definition: { _meta?: unknown }) {
			meta.set(name, definition._meta ?? null);
		},
	};
	registerCmsProxyTools(server as unknown as McpServer, {
		orgSlug: "example",
		forwardedAuth: undefined,
		serviceApiKey: undefined,
		internalAuthToken: undefined,
		environment: "production",
	});
	for (const name of [
		"create_section",
		"update_section",
		"delete_section",
		"set_content_blocks",
	]) {
		expect(meta.get(name)).toEqual({
			"com.tedix/policy": {
				riskTier: "high_impact_write",
				blastRadius: "tenant",
			},
		});
		// The gateway catalog sync rejects a policy this parser drops.
		expect(
			parseToolPolicyMetadata(meta.get(name) as Record<string, unknown>),
		).not.toBeNull();
	}
	expect(meta.get("list_sections")).toBeNull();
	expect(meta.get("get_section")).toBeNull();
});
