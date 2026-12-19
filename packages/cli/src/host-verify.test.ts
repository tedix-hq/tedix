import { expect, test } from "bun:test";
import { claudeSetupRead, cursorSetupRead } from "./host-verify";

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

test("Cursor prompt and assistant text do not count as a profile call", () => {
	const output = [
		'{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Call the Tedix get_profile tool once."}]}}',
		'{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"I could not call get_profile."}]}}',
	].join("\n");

	expect(cursorSetupRead(output).called).toBe(false);
});

test("Cursor recognizes a profile call by its tool name", () => {
	const mcpCall =
		'{"type":"tool_call","subtype":"started","tool_call":{"mcpToolCall":{"args":{"toolName":"tedix_get_profile","args":{}}}}}';
	const functionCall =
		'{"type":"tool_call","subtype":"started","tool_call":{"function":{"name":"get_profile","arguments":"{}"}}}';

	expect(cursorSetupRead(mcpCall).called).toBe(true);
	expect(cursorSetupRead(functionCall).called).toBe(true);
});

test("Cursor ignores other tool calls that mention get_profile", () => {
	const output =
		'{"type":"tool_call","subtype":"started","tool_call":{"mcpToolCall":{"args":{"toolName":"tedix_get_profile_help","args":{"query":"get_profile"}}}}}';

	expect(cursorSetupRead(output).called).toBe(false);
});
