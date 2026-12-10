import { describe, expect, it } from "vite-plus/test";
import { mcpToolsListResultTransform } from "../mcp-result-transform";
import { TOOLS_LIST_PAGE_SIZE } from "./tools-list-pagination";

/** Zero-padded names so byte order == numeric order. */
function makeTools(count: number): Array<{ name: string }> {
	return Array.from({ length: count }, (_, i) => ({
		name: `tool_${String(i).padStart(4, "0")}`,
	}));
}

describe("mcpToolsListResultTransform pagination", () => {
	const bigCount = TOOLS_LIST_PAGE_SIZE + 50;

	function transform() {
		return mcpToolsListResultTransform(
			Array.from({ length: bigCount }, (_, i) => ({
				toolId: `tool_${String(i).padStart(4, "0")}`,
			})),
			undefined,
			new Headers({ "x-tedix-auth-type": "service" }),
		);
	}

	type TransformInput = Parameters<ReturnType<typeof transform>>[0];

	function listRequest(cursor?: unknown): TransformInput["request"] {
		return {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
			params: cursor === undefined ? {} : { cursor },
		} as TransformInput["request"];
	}

	function listResponse(tools: Array<{ name: string }>) {
		return {
			jsonrpc: "2.0",
			id: 1,
			result: { tools },
		} as TransformInput["response"];
	}

	// Unsorted input proves pagination anchors on the deterministic sort.
	const wireTools = makeTools(bigCount).reverse();

	function resultOf(message: unknown): {
		tools: Array<{ name: string }>;
		nextCursor?: string;
	} {
		const result = (message as { result?: unknown }).result;
		expect(result).toBeDefined();
		return result as { tools: Array<{ name: string }>; nextCursor?: string };
	}

	it("continues page 2 after the boundary with no overlap and no nextCursor at the end", () => {
		const page1 = resultOf(
			transform()({
				request: listRequest(),
				response: listResponse(wireTools),
			}),
		);
		const page2 = resultOf(
			transform()({
				request: listRequest(page1.nextCursor),
				response: listResponse(wireTools),
			}),
		);
		expect(page2.tools).toHaveLength(bigCount - TOOLS_LIST_PAGE_SIZE);
		expect(page2.tools[0]?.name).toBe(
			`tool_${String(TOOLS_LIST_PAGE_SIZE).padStart(4, "0")}`,
		);
		expect(page2.nextCursor).toBeUndefined();
		const page1Names = new Set(page1.tools.map((tool) => tool.name));
		for (const tool of page2.tools) {
			expect(page1Names.has(tool.name)).toBe(false);
		}
	});

	it("answers an invalid cursor with -32602", () => {
		const message = transform()({
			request: listRequest("definitely-not-a-cursor"),
			response: listResponse(wireTools),
		});
		expect(message).toMatchObject({
			id: 1,
			error: { code: -32602 },
		});
		expect("result" in (message as Record<string, unknown>)).toBe(false);
	});
});
