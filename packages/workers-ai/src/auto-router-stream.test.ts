import { expect, it } from "vite-plus/test";
import { autoRouterSdkStream } from "./auto-router-stream";

it("finishes an Auto Router tool call with empty arguments", async () => {
	const frames = [
		{
			choices: [
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "call-0",
								function: { name: "get_status", arguments: "" },
							},
						],
					},
				},
			],
		},
		{ choices: [{ finish_reason: "tool_calls" }] },
		{ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } },
	];
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const events = frames.map(
				(frame) => `data: ${JSON.stringify(frame)}\n\n`,
			);
			controller.enqueue(new TextEncoder().encode(events.join("")));
			controller.close();
		},
	});
	const parts = [];
	for await (const part of autoRouterSdkStream(body, undefined)) {
		parts.push(part);
	}
	expect(parts).toEqual([
		{ type: "stream-start", warnings: [] },
		{ type: "tool-input-start", id: "call-0", toolName: "get_status" },
		{ type: "tool-input-end", id: "call-0" },
		{
			type: "tool-call",
			toolCallId: "call-0",
			toolName: "get_status",
			input: "{}",
		},
		expect.objectContaining({ type: "finish", finishReason: "tool-calls" }),
	]);
});
