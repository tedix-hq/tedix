import { expect, test } from "bun:test";
import { runAppsCommand } from "./apps-stats";

function statsClient(toolCount: number) {
	const tools = Array.from({ length: toolCount }, (_, i) => ({
		toolName: `tool_${i}`,
		totalCalls: 2,
		successCalls: 1,
		failedCalls: 1,
		successRate: 50,
		avgDurationMs: 1,
		maxDurationMs: 2,
	}));
	return {
		runCode: async () => ({
			result: {
				app: { id: "a", name: "Demo", slug: "demo" },
				summary: {
					totalEvents: 10,
					toolCalls: 8,
					promptCalls: 1,
					codeExecs: 1,
					successRate: 87.5,
					avgDurationMs: 3,
					uniqueUsers: 2,
					uniqueCallerTypes: [],
				},
				breakdown: { tools },
			},
		}),
	};
}

test("apps stats prints the success rate and notes when the tool list is capped", async () => {
	const few = await runAppsCommand(statsClient(2), ["stats", "demo"], {
		json: false,
	});
	expect(few).toContain("Success rate 88%");
	expect(few).not.toContain("top 200 tools");

	const capped = await runAppsCommand(statsClient(200), ["stats", "demo"], {
		json: false,
	});
	expect(capped).toContain("Tool errors 200 (top 200 tools)");
});
