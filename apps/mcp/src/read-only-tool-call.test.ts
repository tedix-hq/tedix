import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { expect, it } from "vite-plus/test";
import { isReadOnlyToolCall } from "./read-only-tool-call";
import type { ResolvedApp } from "./resolution-types";

function toolCall(name: string) {
	return new Request("https://example.com/mcp", {
		method: "POST",
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name },
		}),
	});
}

it("recognizes a read but stops early when the same call exceeds the body limit", async () => {
	const request = toolCall("example__read_messages");
	expect(await isReadOnlyToolCall(request, null)).toBe(true);

	const prefix = new Uint8Array(await request.arrayBuffer());
	const padding = new Uint8Array(MCP_REQUEST_BODY_MAX_BYTES / 4).fill(0x20);
	const totalPaddingChunks = 12;
	let paddingChunksRead = 0;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(prefix);
		},
		pull(controller) {
			controller.enqueue(padding);
			if (++paddingChunksRead === totalPaddingChunks) controller.close();
		},
	});
	const init = {
		method: "POST",
		body,
		duplex: "half",
	};
	const oversized = new Request(request.url, init);

	expect(await isReadOnlyToolCall(oversized, null)).toBe(false);
	expect(paddingChunksRead).toBeLessThan(totalPaddingChunks);
});

it("recognizes the built-in catalog only on a gateway that serves it", async () => {
	const request = toolCall("get_native_tool_schema");
	const mcpConfig = {
		codeMode: true,
		authMode: "authenticated",
		capabilities: [],
		enforcePolicies: false,
	} as const satisfies NonNullable<
		NonNullable<ResolvedApp["metadata"]>["mcpConfig"]
	>;
	const gateway: ResolvedApp = {
		app: { id: "app", name: "Example", slug: "example-unified", domain: null },
		metadata: { mcpConfig },
		tools: [],
	};

	expect(
		await isReadOnlyToolCall(request, {
			...gateway,
			app: { ...gateway.app, slug: "connect" },
			metadata: {
				mcpConfig: { ...mcpConfig, multiOrgConsent: true },
			},
		}),
	).toBe(false);
	expect(await isReadOnlyToolCall(request, gateway)).toBe(true);
});
