import { describe, expect, it } from "vite-plus/test";
import { mcpToolsListResultTransform } from "./mcp-result-transform";

const transform = mcpToolsListResultTransform([], undefined, new Headers());
type TransformInput = Parameters<typeof transform>[0];

function call(result: Record<string, unknown>) {
	return transform({
		request: {
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "example" },
		},
		response: { jsonrpc: "2.0", id: 7, result },
	} as TransformInput);
}

describe("MCP wire result transformation", () => {
	it("rewrites generic task status and timing fields", () => {
		expect(
			call({
				_meta: {
					"tedix/genericTask": {
						taskId: "task-1",
						status: "completed",
						createdAt: "created",
						lastUpdatedAt: "updated",
						ttlMs: 1000,
						pollIntervalMs: 20,
					},
				},
			}),
		).toEqual({
			jsonrpc: "2.0",
			id: 7,
			result: {
				resultType: "task",
				taskId: "task-1",
				status: "completed",
				createdAt: "created",
				lastUpdatedAt: "updated",
				ttlMs: 1000,
				pollIntervalMs: 20,
			},
		});
	});
});

it("keeps advisory inferred schemas out of normative tools/list output schemas", () => {
	const transform = mcpToolsListResultTransform(
		[
			{
				toolId: "example",
				outputSchema: { type: "object", "x-tedix-provenance": "inferred" },
			},
		],
		undefined,
		new Headers(),
	);
	const result = transform({
		request: { jsonrpc: "2.0", id: 1, method: "tools/list" },
		response: {
			jsonrpc: "2.0",
			id: 1,
			result: { tools: [{ name: "example", inputSchema: { type: "object" } }] },
		},
	} as TransformInput);
	expect(result).toMatchObject({ result: { tools: [{ name: "example" }] } });
	expect(JSON.stringify(result)).not.toContain("outputSchema");
});
