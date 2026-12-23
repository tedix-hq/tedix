import { expect, it } from "vite-plus/test";
import { createMcpAuthMiddleware } from "./middleware";

it("grants gateway tokens exactly the configured scopes and none by default", async () => {
	const request = new Request("https://mcp.internal/mcp", {
		headers: { Authorization: "Bearer shared-secret" },
	});
	const unscoped = await createMcpAuthMiddleware({
		gatewayToken: "shared-secret",
	})(request);
	expect(unscoped).toMatchObject({
		authMethod: "gateway-token",
		scopes: [],
	});

	const scoped = await createMcpAuthMiddleware({
		gatewayToken: "shared-secret",
		gatewayScopes: ["mcp:content.read"],
	})(request);
	expect(scoped).toMatchObject({ scopes: ["mcp:content.read"] });
});
