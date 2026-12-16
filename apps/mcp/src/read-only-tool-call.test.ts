import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { expect, it } from "vite-plus/test";
import { isReadOnlyToolCall } from "./read-only-tool-call";

const readCall = JSON.stringify({
	jsonrpc: "2.0",
	id: 1,
	method: "tools/call",
	params: { name: "example__read_messages" },
});

it("recognizes a read-only tool call within the body limit", async () => {
	const request = new Request("https://example.com/mcp", {
		method: "POST",
		body: readCall,
	});

	expect(await isReadOnlyToolCall(request, null)).toBe(true);
	expect(await request.text()).toBe(readCall);
});

it("rejects an oversized streamed tool call before reading its whole body", async () => {
	const padding = new Uint8Array(MCP_REQUEST_BODY_MAX_BYTES / 4).fill(0x20);
	const totalPaddingChunks = 12;
	let paddingChunksRead = 0;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(readCall));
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
	const request = new Request("https://example.com/mcp", init);

	expect(await isReadOnlyToolCall(request, null)).toBe(false);
	expect(paddingChunksRead).toBeLessThan(totalPaddingChunks);
});
