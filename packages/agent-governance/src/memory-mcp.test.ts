import { expect, test } from "vite-plus/test";
import { McpMemoryAdapter } from "./memory-mcp";

test("reports only the first 300 characters of the first text item in an MCP error", async () => {
	const preview = "Backend failed: ".padEnd(300, "x");
	const memory = new McpMemoryAdapter(
		async () => ({
			isError: true,
			content: [
				{ type: "image" },
				{ type: "text", text: preview.padEnd(10 * 1024, "x") },
				{ type: "text", text: "Extra tool output" },
			],
		}),
		"test",
	);

	await expect(memory.read("key")).rejects.toHaveProperty(
		"message",
		`Memory MCP open_nodes failed: ${preview}`,
	);
});
