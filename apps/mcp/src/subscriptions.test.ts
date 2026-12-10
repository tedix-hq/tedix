import { describe, expect, it } from "vite-plus/test";
import { McpSubscriptionDurableObject } from "./subscriptions";

async function readSseMessage(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	bufferState: { buffer: string },
): Promise<Record<string, unknown>> {
	const decoder = new TextDecoder();
	for (let i = 0; i < 10; i++) {
		const boundary = bufferState.buffer.indexOf("\n\n");
		if (boundary >= 0) {
			const frame = bufferState.buffer.slice(0, boundary);
			bufferState.buffer = bufferState.buffer.slice(boundary + 2);
			const data = frame
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (data) return JSON.parse(data) as Record<string, unknown>;
		}
		const { value, done } = await reader.read();
		if (done) break;
		bufferState.buffer += decoder.decode(value, { stream: true });
	}
	throw new Error(`no SSE message received: ${bufferState.buffer}`);
}

function makeSubscriptionRequest(body: Record<string, unknown>): Request {
	return new Request("https://mcp-subscriptions.internal/listen", {
		method: "POST",
		body: JSON.stringify({
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			authHeaders: {},
			corsOrigin: "https://client.example",
			organizationId: "org-1",
			...body,
		}),
	});
}

describe("McpSubscriptionDurableObject — cross-tenant fan-out", () => {
	// The subscription do is sharded by appId, so one instance holds subscribers
	// from every organization connected to a shared or aggregate app. The org
	// comparison is therefore the only tenant boundary inside it. It used to read
	// `if (event.organizationId && subscription.input.organizationId)`, skipping
	// the check whenever either side was null — and `publishMcpInventoryListChanged`
	// omitted the org entirely, so every `*_list_changed` publish was delivered to
	// every tenant on the app.
	it("does not deliver an org-less event to an org-scoped subscriber", async () => {
		const durableObject = new McpSubscriptionDurableObject(
			{} as DurableObjectState,
			{} as CloudflareEnv,
		);
		const response = await durableObject.fetch(
			makeSubscriptionRequest({
				requestId: "sub-tenant-a",
				organizationId: "org-a",
				params: { notifications: { toolsListChanged: true } },
			}),
		);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing response body");
		const buffer = { buffer: "" };
		try {
			await readSseMessage(reader, buffer); // ack
			const publish = await durableObject.fetch(
				new Request("https://mcp-subscriptions.internal/publish", {
					method: "POST",
					body: JSON.stringify({
						// No organizationId — the exact shape the inventory publisher sent.
						method: "notifications/tools/list_changed",
					}),
				}),
			);
			expect(await publish.json()).toMatchObject({ ok: true, delivered: 0 });
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	});

	it("does not deliver one tenant's event to another tenant's subscriber", async () => {
		const durableObject = new McpSubscriptionDurableObject(
			{} as DurableObjectState,
			{} as CloudflareEnv,
		);
		const response = await durableObject.fetch(
			makeSubscriptionRequest({
				requestId: "sub-tenant-a",
				organizationId: "org-a",
				params: { notifications: { toolsListChanged: true } },
			}),
		);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing response body");
		const buffer = { buffer: "" };
		try {
			await readSseMessage(reader, buffer); // ack
			const publish = await durableObject.fetch(
				new Request("https://mcp-subscriptions.internal/publish", {
					method: "POST",
					body: JSON.stringify({
						organizationId: "org-b",
						method: "notifications/tools/list_changed",
					}),
				}),
			);
			expect(await publish.json()).toMatchObject({ ok: true, delivered: 0 });
		} finally {
			await reader.cancel().catch(() => undefined);
		}
	});
});
