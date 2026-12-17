import assert from "node:assert/strict";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";
import { serveMcp } from "./request-mcp";

const host = {
	ensureIdentity: async () => {},
	state: { slug: "fixture" },
	env: { LOADER: {} },
	computerWorkspace: () => ({ workspace: {} }),
	computerEnvironment: () => ({}),
	workstationAiTool: () => ({}),
} as unknown as Parameters<typeof serveMcp>[0];

const protocolVersion = "2026-07-28";
const request = new Request("https://fixture.tedi.example/mcp", {
	method: "POST",
	headers: {
		Accept: "application/json, text/event-stream",
		"Content-Type": "application/json",
		"Mcp-Method": "tools/call",
		"Mcp-Name": "execute",
		"Mcp-Protocol-Version": protocolVersion,
		[TEDI_MCP_AUTH_CONTEXT_HEADER]: encodeTediMcpCaller({
			method: "jwt",
			principalId: "fixture-user",
			principalType: "user",
			scopes: ["tedi:config.write"],
		}),
	},
	body: JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: {
			name: "execute",
			arguments: { code: "async () => 1".padEnd(200_001) },
			_meta: {
				"io.modelcontextprotocol/protocolVersion": protocolVersion,
				"io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
				"io.modelcontextprotocol/clientCapabilities": {},
			},
		},
	}),
});

const digest = crypto.subtle.digest;
let hashCalls = 0;
crypto.subtle.digest = async () => {
	hashCalls++;
	throw new Error("Oversized code reached hashing");
};

try {
	const response = await serveMcp(host, request, {});
	assert.equal(response.status, 200);
	const { result } = (await response.json()) as {
		result: { isError: boolean; content: Array<{ text: string }> };
	};
	assert.equal(hashCalls, 0);
	assert.equal(result.isError, true);
	const [message] = result.content;
	assert.ok(message);
	assert.match(message.text, /Input validation error.*execute/is);
	assert.match(message.text, /200000/);
} finally {
	crypto.subtle.digest = digest;
}
