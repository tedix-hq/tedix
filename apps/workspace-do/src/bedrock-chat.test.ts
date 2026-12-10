import { expect, test } from "bun:test";
import {
	chatStreamFromConverse,
	converseRequestFromChat,
} from "./bedrock-chat";

test("a chat with a tool call becomes alternating Converse turns", () => {
	const request = converseRequestFromChat({
		messages: [
			{ role: "system", content: "Be brief." },
			{ role: "user", content: "Look it up" },
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{ id: "t1", function: { name: "search", arguments: '{"q":"x"}' } },
					{ id: "t2", function: { name: "open", arguments: "{}" } },
				],
			},
			{ role: "tool", tool_call_id: "t1", content: "found" },
			{ role: "tool", tool_call_id: "t2", content: "opened" },
		],
		tools: [{ function: { name: "search", parameters: { type: "object" } } }],
		max_tokens: 100,
	});
	expect(request.system).toEqual([{ text: "Be brief." }]);
	expect(request.messages.map((m) => [m.role, m.content.length])).toEqual([
		["user", 1],
		["assistant", 2],
		["user", 2],
	]);
	expect(request.inferenceConfig).toEqual({ maxTokens: 100 });
	expect(request.toolConfig?.tools[0]?.toolSpec.name).toBe("search");
});

test("a Converse reply becomes one chat chunk with its usage", async () => {
	const { response, inputTokens, outputTokens } = chatStreamFromConverse(
		{
			output: {
				message: {
					content: [
						{ text: "Hi" },
						{ toolUse: { toolUseId: "t1", name: "search", input: { q: 1 } } },
					],
				},
			},
			stopReason: "tool_use",
			usage: { inputTokens: 12, outputTokens: 5 },
		},
		"us.amazon.nova-micro-v1:0",
	);
	expect([inputTokens, outputTokens]).toEqual([12, 5]);
	const text = await response.text();
	const chunk = JSON.parse(text.split("\n")[0]!.slice(6));
	expect(chunk.choices[0].finish_reason).toBe("tool_calls");
	expect(chunk.choices[0].delta.tool_calls[0].function.arguments).toBe(
		'{"q":1}',
	);
	expect(chunk.usage.prompt_tokens).toBe(12);
});

test.each([
	[[" \n<think", "ing>first\nstep</thinking>\n\nnova ok"], "nova ok"],
	[["<thinking>unfinished"], ""],
	[
		["  Here is a literal <thinking> tag."],
		"  Here is a literal <thinking> tag.",
	],
] as const)(
	"keeps only answer text in the Converse chat delta: %j",
	async (parts, answer) => {
		const { response } = chatStreamFromConverse(
			{ output: { message: { content: parts.map((text) => ({ text })) } } },
			"us.amazon.nova-micro-v1:0",
		);
		const [line] = (await response.text()).split("\n");
		expect(JSON.parse(line!.slice(6)).choices[0].delta.content).toBe(answer);
	},
);
