import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { McpClientManager } from "../src/client-manager";
import type { McpServerConfig } from "../src/types";

type FetchCall = { method: string; params: Record<string, unknown> };

function response(result: unknown): Response {
	return Response.json({ jsonrpc: "2.0", id: crypto.randomUUID(), result });
}

function managerWithConnection(config: McpServerConfig): McpClientManager {
	const manager = new McpClientManager();
	(
		manager as unknown as {
			connections: Map<string, { config: McpServerConfig }>;
		}
	).connections.set("srv", { config });
	return manager;
}

afterEach(() => vi.unstubAllGlobals());

describe("persisted MCP Task lifecycle", () => {
	it("reads, updates, and cancels without replaying tools/call", async () => {
		const calls: FetchCall[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: unknown, init: RequestInit) => {
				const body = JSON.parse(String(init.body)) as FetchCall;
				if (body.method === "server/discover") {
					return response({
						resultType: "complete",
						supportedVersions: ["2026-07-28"],
					});
				}
				calls.push(body);
				if (body.method === "tasks/get") {
					return response({
						resultType: "complete",
						taskId: "task-1",
						status: "working",
						createdAt: "2026-08-23T00:00:00.000Z",
						lastUpdatedAt: "2026-08-23T00:00:01.000Z",
						ttlMs: null,
					});
				}
				return response({ resultType: "complete" });
			}),
		);
		const manager = managerWithConnection({
			url: "https://peer.example/mcp",
		});

		await expect(manager.getTask("srv", "task-1")).resolves.toMatchObject({
			taskId: "task-1",
			status: "working",
		});
		await manager.updateTask("srv", "task-1", { approval: { accept: true } });
		await manager.cancelTask("srv", "task-1");

		expect(calls.map(({ method }) => method)).toEqual([
			"tasks/get",
			"tasks/update",
			"tasks/cancel",
		]);
		expect(calls[1]?.params).toMatchObject({
			taskId: "task-1",
			inputResponses: { approval: { accept: true } },
		});
	});
});
