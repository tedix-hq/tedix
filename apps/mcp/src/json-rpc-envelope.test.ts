import { expect, it } from "vite-plus/test";
import {
	jsonRpcEnvelopeErrorResponse,
	jsonRpcEnvelopeResponse,
	resolvedMcpServerInfo,
} from "./json-rpc-envelope";

it("uses the default handshake identity when MCP config fields are invalid", () => {
	const serverInfo = resolvedMcpServerInfo({
		app: { name: "Example", description: null, logoUrl: null },
		metadata: {
			mcpConfig: {
				serverName: 42,
				serverVersion: {},
				resourceDocumentation: "javascript:x",
			},
		},
	});

	expect(serverInfo).toMatchObject({
		name: "Example MCP",
		version: expect.any(String),
	});
	expect(serverInfo).not.toHaveProperty("websiteUrl");
});

it.each([
	[-32_603, 500],
	[-32_600, 400],
	[-32_601, 404],
])("maps fast-path JSON-RPC error %i to HTTP %i", (code, status) => {
	const response = jsonRpcEnvelopeErrorResponse(
		{ body: { id: 1 } },
		code,
		"error",
	);
	expect(response.status).toBe(status);
});

it("echoes only string or number ids in fast-path responses", async () => {
	for (const [id, expected] of [
		[{ a: 1 }, null],
		[undefined, null],
		["x", "x"],
		[0, 0],
	] as const) {
		const envelope = { body: { id } };
		const error = await jsonRpcEnvelopeErrorResponse(
			envelope,
			-32_600,
			"bad",
		).json();
		const success = await jsonRpcEnvelopeResponse(envelope, {}).json();
		expect(error).toMatchObject({ id: expected });
		expect(success).toMatchObject({ id: expected });
	}
});
