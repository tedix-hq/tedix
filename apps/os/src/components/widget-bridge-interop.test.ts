// @vitest-environment node
import { App } from "@modelcontextprotocol/ext-apps";
import type { Transport, JSONRPCMessage } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { createWidgetAppBridge } from "./widget-app-bridge";

class Pipe implements Transport {
	peer!: Pipe;
	onmessage?: Transport["onmessage"];
	onclose?: () => void;
	onerror?: (error: Error) => void;
	async start() {}
	async send(message: JSONRPCMessage) {
		this.peer.onmessage?.(structuredClone(message));
	}
	async close() {
		this.onclose?.();
	}
}
function pair() {
	const a = new Pipe();
	const b = new Pipe();
	a.peer = b;
	b.peer = a;
	return [a, b] as const;
}

describe("MCP Apps guest with the Tedix host bridge", () => {
	it("initializes permissions/theme, calls tools, receives results and updates model context", async () => {
		const call = vi.fn(async () => ({
			content: [],
			structuredContent: { ok: true },
		}));
		const update = vi.fn(async () => ({}));
		const host = createWidgetAppBridge(
			call,
			update,
			{ theme: "dark" },
			{ camera: {} },
		);
		const guest = new App(
			{ name: "widget", version: "1" },
			{},
			{ autoResize: false },
		);
		const result = vi.fn();
		guest.addEventListener("toolresult", result);
		const [a, b] = pair();
		try {
			await host.connect(a);
			await guest.connect(b);
			expect(guest.getHostContext()).toMatchObject({ theme: "dark" });
			expect(guest.getHostCapabilities()).toMatchObject({
				sandbox: { permissions: { camera: {} } },
			});
			await expect(
				guest.callServerTool({ name: "list_items", arguments: {} }),
			).resolves.toMatchObject({ structuredContent: { ok: true } });
			await guest.updateModelContext({ structuredContent: { selected: 3 } });
			expect(update).toHaveBeenCalledWith(
				{ structuredContent: { selected: 3 } },
				expect.anything(),
			);
			await host.sendToolInput({ arguments: {} });
			await host.sendToolResult({
				content: [],
				structuredContent: { rows: [1, 2] },
			});
			expect(result).toHaveBeenCalledWith(
				expect.objectContaining({ structuredContent: { rows: [1, 2] } }),
			);
		} finally {
			await guest.close();
			await host.close();
		}
	});
});
