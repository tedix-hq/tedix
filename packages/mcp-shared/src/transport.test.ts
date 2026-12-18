import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";
import { buildPaymentRequiredResult } from "./payment";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_CLIENT_INFO_META_KEY,
	MCP_METHOD_HEADER,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_META_KEY,
} from "./protocol";
import { createMcpServer } from "./server";
import { enforceSupportedMcpProtocol } from "./transport-protocol";
import { mountMcp } from "./transport";

const URL_OK = "https://test.local/mcp";
const ACCEPT_BOTH = "application/json, text/event-stream";

function buildServer() {
	const server = createMcpServer({
		name: "parity-test",
		version: "0.0.1",
	});

	server.registerTool(
		"echo",
		{
			title: "echo",
			description: "Echo back input",
			inputSchema: { msg: z.string() },
		},
		async ({ msg }) => ({
			content: [{ type: "text" as const, text: `echo:${msg}` }],
		}),
	);

	server.registerTool(
		"boom",
		{
			title: "boom",
			description: "Throw an error",
			inputSchema: {},
		},
		async () => {
			throw new Error("intentional-failure");
		},
	);

	server.registerTool(
		"meta_echo",
		{
			title: "meta_echo",
			description: "Echo request metadata",
			inputSchema: {},
		},
		async (_args, ctx) => ({
			content: [
				{
					type: "text" as const,
					text: JSON.stringify(ctx?.mcpReq?._meta ?? {}),
				},
			],
		}),
	);

	server.registerTool(
		"paid_v2",
		{
			title: "paid_v2",
			description: "Requires x402 v2 payment",
			inputSchema: {},
		},
		async () =>
			buildPaymentRequiredResult({
				protocol: "x402",
				toolId: "paid_v2",
				requirementId: "req_v2_123",
				requirements: {
					x402Version: 2,
					resource: {
						url: "mcp://parity-test/tools/paid_v2#req_v2_123",
						description: "Pay to call paid_v2",
						mimeType: "application/json",
					},
					accepts: [
						{
							scheme: "exact",
							network: "eip155:84532",
							asset: "0x0000000000000000000000000000000000000001",
							amount: "10000",
							payTo: "0x0000000000000000000000000000000000000002",
							maxTimeoutSeconds: 300,
							extra: { requirementId: "req_v2_123" },
						},
					],
				},
			}),
	);

	return server;
}

async function call(req: Request, opts?: Parameters<typeof mountMcp>[2]) {
	return mountMcp(buildServer(), req, {
		cors: { origin: "https://example.com" },
		requiredClientExtensions: [],
		...opts,
	});
}

function postRpc(
	body: unknown,
	init: { accept?: string; contentType?: string } = {},
) {
	return new Request(URL_OK, {
		method: "POST",
		headers: {
			Accept: init.accept ?? ACCEPT_BOTH,
			"Content-Type": init.contentType ?? "application/json",
		},
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

const MODERN = MCP_MODERN_PROTOCOL_VERSION;
// The finalized 2026-07-28 revision requires all three request _meta fields.
const MODERN_META = {
	[MCP_PROTOCOL_VERSION_META_KEY]: MODERN,
	[MCP_CLIENT_INFO_META_KEY]: { name: "test-client", version: "1" },
	[MCP_CLIENT_CAPABILITIES_META_KEY]: {},
};

function modernPost(
	body: { id: number; method: string; params?: Record<string, unknown> },
	headers: Record<string, string | null> = {},
) {
	const requestHeaders = new Headers({
		Accept: ACCEPT_BOTH,
		"Content-Type": "application/json",
		"MCP-Protocol-Version": MODERN,
		[MCP_METHOD_HEADER]: body.method,
	});
	for (const [name, value] of Object.entries(headers)) {
		if (value === null) requestHeaders.delete(name);
		else requestHeaders.set(name, value);
	}
	return new Request(URL_OK, {
		method: "POST",
		headers: requestHeaders,
		body: JSON.stringify({ jsonrpc: "2.0", ...body }),
	});
}

describe("transport — MCP 2026-07-28 modern mode", () => {
	it("serves Claude's legacy initialization and subsequent calls", async () => {
		async function readMessage(response: Response) {
			const text = await response.text();
			const payload = response.headers
				.get("Content-Type")
				?.includes("text/event-stream")
				? text
						.split("\n")
						.find((line) => line.startsWith("data:"))!
						.slice(5)
				: text;
			return JSON.parse(payload);
		}
		const initialize = postRpc({
			jsonrpc: "2.0",
			id: 0,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "claude-code", version: "2.1.304" },
			},
		});
		expect(enforceSupportedMcpProtocol(initialize)).toBeNull();
		const response = await mountMcp(buildServer(), initialize);
		expect(response.status).toBe(200);
		expect(await readMessage(response)).toMatchObject({
			id: 0,
			result: { protocolVersion: "2025-11-25" },
		});
		const tools = postRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		tools.headers.set("MCP-Protocol-Version", "2025-11-25");
		expect(enforceSupportedMcpProtocol(tools)).toBeNull();
		const listed = await mountMcp(buildServer(), tools);
		expect(listed.status).toBe(200);
		const body = (await readMessage(listed)) as {
			result: { tools: { name: string }[]; resultType?: string };
		};
		expect(body.result.tools.map((t) => t.name)).toContain("echo");
	});

	// SEP-2243 inbound Mcp-Param-* validation is wired through mountMcp via a
	// toolSchemaLookup that binds `echo`'s `msg` arg to an `Msg` header.
	const echoHeaderSchema = {
		type: "object",
		properties: { msg: { type: "string", "x-mcp-header": "Msg" } },
		required: ["msg"],
	};
	const callWithParamSchema = (req: Request) =>
		call(req, { toolSchemaLookup: () => echoHeaderSchema });

	it("rejects a modern tools/call whose Mcp-Param header disagrees with the body (-32020)", async () => {
		const res = await callWithParamSchema(
			modernPost(
				{
					id: 572,
					method: "tools/call",
					params: {
						name: "echo",
						arguments: { msg: "bound" },
						_meta: MODERN_META,
					},
				},
				{
					"Mcp-Method": "tools/call",
					"Mcp-Name": "echo",
					"Mcp-Param-Msg": "different",
				},
			),
		);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
			-32020,
		);
	});
});

describe("transport — MCP protocol", () => {
	it.each([
		{ engine: "SDK", options: {} },
		{ engine: "custom", options: { requiredClientExtensions: [] } },
	])(
		"rejects an oversized body before JSON parsing ($engine)",
		async ({ options }) => {
			const request = postRpc("x".repeat(MCP_REQUEST_BODY_MAX_BYTES + 1));
			const response = await mountMcp(buildServer(), request, options);
			expect(response.status).toBe(413);
		},
	);

	it("distinguishes an invalid JSON-RPC message from malformed JSON", async () => {
		const invalidMessage = await call(postRpc({ foo: 1 }));
		expect(invalidMessage.status).toBe(400);
		expect(await invalidMessage.json()).toMatchObject({
			error: { code: -32_600, message: "Invalid Request" },
		});

		const malformedJson = await call(postRpc('{"foo":'));
		expect(malformedJson.status).toBe(400);
		expect(await malformedJson.json()).toMatchObject({
			error: { code: -32_700 },
		});
	});

	it("keeps an x402 v2 payment challenge as a CallToolResult", async () => {
		const res = await call(
			postRpc({
				jsonrpc: "2.0",
				id: 403,
				method: "tools/call",
				params: { name: "paid_v2", arguments: {} },
			}),
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			error?: { code: number };
			result?: {
				isError?: boolean;
				_meta?: Record<string, { requirements?: { x402Version: number } }>;
			};
		};
		expect(body.error).toBeUndefined();
		expect(body.result?.isError).toBe(true);
		expect(
			body.result?._meta?.["x-tedix/payment-required"]?.requirements
				?.x402Version,
		).toBe(2);
	});
});
