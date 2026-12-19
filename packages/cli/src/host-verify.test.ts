import { expect, test } from "bun:test";
import { claudeSetupRead } from "./host-verify";

test("claudeSetupRead accepts the claude.ai connector's capitalized tool names", () => {
	const stream = [
		{
			type: "system",
			subtype: "init",
			mcp_servers: [{ name: "claude.ai Tedix", status: "connected" }],
			tools: [
				"mcp__claude_ai_Tedix__code",
				"mcp__claude_ai_Tedix__get_profile",
			],
		},
		{
			type: "assistant",
			message: {
				content: [
					{
						type: "tool_use",
						id: "t1",
						name: "mcp__claude_ai_Tedix__get_profile",
					},
				],
			},
		},
		{
			type: "user",
			message: {
				content: [
					{
						type: "tool_result",
						tool_use_id: "t1",
						content: JSON.stringify({ id: "u1", email: "ada@example.com" }),
					},
				],
			},
		},
	]
		.map((event) => JSON.stringify(event))
		.join("\n");
	const read = claudeSetupRead(stream);
	expect(read.hasCode).toBe(true);
	expect(read.account).toBe("ada@example.com");
});
