import { expect, test } from "vite-plus/test";
import {
	bindModernMcpRequest,
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_CLIENT_INFO_META_KEY,
	MCP_METHOD_HEADER,
	MCP_NAME_HEADER,
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_MODERN_PROTOCOL_VERSION,
} from "./protocol";

test("bindModernMcpRequest overrides forged protocol metadata and preserves tracing", () => {
	const clientCapabilities = { extensions: { tasks: {} } };
	const bound = bindModernMcpRequest(
		"tools/call",
		{
			name: "list_orders",
			_meta: {
				traceparent: "00-abc-def-01",
				[MCP_PROTOCOL_VERSION_META_KEY]: "forged",
				[MCP_CLIENT_INFO_META_KEY]: { name: "forged" },
				[MCP_CLIENT_CAPABILITIES_META_KEY]: { elicitation: {} },
			},
		},
		{ clientName: "test-host", clientCapabilities },
	);

	expect(bound.headers).toMatchObject({
		[MCP_PROTOCOL_VERSION_HEADER]: MCP_MODERN_PROTOCOL_VERSION,
		[MCP_METHOD_HEADER]: "tools/call",
		[MCP_NAME_HEADER]: "list_orders",
	});
	expect(bound.params._meta).toMatchObject({
		traceparent: "00-abc-def-01",
		[MCP_PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
		[MCP_CLIENT_INFO_META_KEY]: {
			name: "test-host",
			version: expect.any(String),
		},
	});
	expect(bound.params._meta).toHaveProperty(
		[MCP_CLIENT_CAPABILITIES_META_KEY],
		clientCapabilities,
	);
});
