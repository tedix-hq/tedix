import { expect, test } from "bun:test";
import { antigravityStreamEvent } from "./antigravity-stream";

test("Antigravity's nested stream keeps deltas, native ids, tool starts and authoritative result usage", () => {
	expect(
		antigravityStreamEvent({
			event: "init",
			conversation_id: "native-id",
			init: { cwd: "/workspace" },
		})?.session,
	).toBe("native-id");
	const update = {
		conversation_id: "native-id",
		step_index: 3,
		step_type: "agent_response",
		state: "ACTIVE",
		text_delta: "hello",
		usage: { input_tokens: 30 },
	};
	expect(
		antigravityStreamEvent({ event: "step_update", step_update: update }),
	).toMatchObject({ text: "hello", session: "native-id", usage: undefined });
	expect(
		antigravityStreamEvent({
			event: "step_update",
			step_update: {
				...update,
				step_type: "tool",
				tool_info: { name: "read_file" },
			},
		})?.tool,
	).toBe("read_file");
	const result = {
		conversation_id: "native-id",
		status: "SUCCESS",
		response: "hello world",
		num_turns: 1,
		usage: {
			input_tokens: 30,
			output_tokens: 5,
			cache_read_tokens: 200,
			thinking_tokens: 2,
		},
	};
	expect(antigravityStreamEvent({ event: "result", result })).toMatchObject({
		text: "hello world",
		failed: false,
		turns: 1,
		usage: { input: 230, output: 5, cached: 200, reasoning: 2 },
	});
	expect(
		antigravityStreamEvent({
			event: "result",
			result: { status: "ERROR", error: "Please sign in" },
		}),
	).toMatchObject({ failed: true, error: "Please sign in" });
	expect(antigravityStreamEvent({ type: "unrelated" })).toBeUndefined();
});
