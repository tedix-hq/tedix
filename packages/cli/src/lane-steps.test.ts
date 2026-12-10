import { describe, expect, it } from "bun:test";
import { laneAgentSteps } from "./lane-steps";

describe("run step summaries", () => {
	it("masks secret shapes in step text across all supported harnesses", () => {
		const secret = `ghp_${"A1b2".repeat(9)}`;
		for (const [executor, event] of [
			[
				"codex",
				{
					type: "item.completed",
					item: {
						type: "command_execution",
						command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
						exit_code: 0,
					},
				},
			],
			[
				"opencode",
				{
					type: "tool_use",
					part: {
						tool: "bash",
						state: {
							status: "running",
							input: {
								command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
							},
						},
					},
				},
			],
			[
				"devin",
				{
					type: "tool_use",
					tool_name: "exec",
					tool_input: {
						command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
					},
				},
			],
			[
				"tedi",
				{
					type: "tool.started",
					name: "exec",
					command: `curl -H "Authorization: Bearer ${secret}" https://example.test`,
				},
			],
		] as const) {
			const [step] = laneAgentSteps(executor, event);
			expect(step!.kind).toBe("command");
			expect(step!.text).not.toContain(secret);
		}
	});
});
