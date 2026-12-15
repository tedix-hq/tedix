import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { countToolCall, handleToolCallCounts } from "./tool-call-counts";

afterEach(() => vi.restoreAllMocks());

describe("tool call counter", () => {
	it("answers a non-JSON increment with 400", async () => {
		const response = await handleToolCallCounts(
			new Request("https://tool-counts.internal/tool-counts/increment", {
				method: "POST",
				body: "not json",
			}),
			{} as DurableObjectStorage,
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "Invalid tool name" });
	});

	it("logs an unavailable counter as a warning", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const pending: Promise<void>[] = [];
		const env = {
			MCP_SUBSCRIPTIONS: {
				getByName: () => ({
					fetch: async () => new Response("down", { status: 503 }),
				}),
			},
		} as unknown as CloudflareEnv;

		countToolCall(env, { waitUntil: (p) => void pending.push(p) }, "some_tool");
		await Promise.all(pending);

		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: "mcp.tool_counts.failed" }),
		);
		expect(error).not.toHaveBeenCalled();
	});
});
