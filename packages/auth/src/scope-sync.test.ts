/**
 * `generateScopeManifest` must describe the scopes the MCP edge enforces.
 *
 * It used to map every tool through `toolToScope`, which is only the resolver's
 * `enforcePolicies: true` branch — so a coarse-mode app's manifest named scopes
 * nothing ever demanded, while the scopes the edge DOES demand went unlisted.
 */

import { describe, expect, it } from "vite-plus/test";
import { generateScopeManifest } from "./scope-sync";

const BASE = {
	serverUrl: "https://acme.mcp.tedix.dev",
	descopeResourceId: "res-1",
};

describe("generateScopeManifest", () => {
	it("returns an explicit incomplete manifest when a configured tool has no edge mapping", () => {
		const manifest = generateScopeManifest({
			...BASE,
			tools: [
				{
					name: "list_posts",
					toolTypeId: "rpc",
					config: { endpoint: "content/listPosts" },
					authRequired: true,
				},
				{
					name: "resolve_mcp_credentials",
					toolTypeId: "rpc",
					config: { endpoint: "mcpCredentials/resolve" },
					authRequired: true,
				},
			],
		});

		expect(manifest.complete).toBe(false);
		expect(manifest.unclassifiedTools).toEqual(["resolve_mcp_credentials"]);
		expect(manifest.toolScopes.map((entry) => entry.toolName)).toEqual([
			"list_posts",
		]);
	});
});
