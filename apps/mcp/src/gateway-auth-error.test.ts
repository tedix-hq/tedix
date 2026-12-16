import { describe, expect, it } from "vite-plus/test";
import { formatGatewayAuthResponse } from "./gateway-auth-error";

describe("formatGatewayAuthResponse", () => {
	it("adds the resource-metadata challenge to a 401 that has none", async () => {
		const response = await formatGatewayAuthResponse(
			Response.json({ error: "invalid_delegated_mcp_token" }, { status: 401 }),
			"gateway.example.test",
		);
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toBe(
			'Bearer resource_metadata="https://gateway.example.test/.well-known/oauth-protected-resource", error="invalid_token"',
		);
	});

	it("keeps a challenge the route already set, and leaves 403 alone", async () => {
		const challenge = 'Bearer resource_metadata="https://x.test/m", scope="a"';
		const kept = await formatGatewayAuthResponse(
			Response.json(
				{ error: "authentication_required" },
				{ status: 401, headers: { "WWW-Authenticate": challenge } },
			),
			"gateway.example.test",
		);
		expect(kept.headers.get("WWW-Authenticate")).toBe(challenge);
		const denied = await formatGatewayAuthResponse(
			Response.json({ error: "forbidden" }, { status: 403 }),
			"gateway.example.test",
		);
		expect(denied.headers.has("WWW-Authenticate")).toBe(false);
	});
});
