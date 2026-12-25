import { expect, test } from "bun:test";
import {
	fauxAssistantMessage,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai";
import { RUN_CODE_TOOL } from "./prompt";
import { closeOpenToolCalls } from "./turn-compaction";

const user = (content: string, timestamp = 0): Message => ({
	role: "user",
	content,
	timestamp,
});
const toolResult = (toolCallId: string, text: string): Message => ({
	role: "toolResult",
	toolCallId,
	toolName: RUN_CODE_TOOL,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 0,
});

test("closes tool calls an interrupted turn left without a result", () => {
	const history = closeOpenToolCalls([
		user("Write it", 1),
		fauxAssistantMessage(
			[
				fauxToolCall(RUN_CODE_TOOL, { code: "a" }, { id: "call-a" }),
				fauxToolCall(RUN_CODE_TOOL, { code: "b" }, { id: "call-b" }),
			],
			{ stopReason: "toolUse" },
		),
		toolResult("call-a", "ok"),
		user("Continue", 3),
	]);
	expect(history.map((m) => m.role)).toEqual([
		"user",
		"assistant",
		"toolResult",
		"toolResult",
		"user",
	]);
	expect(history[3]).toMatchObject({
		role: "toolResult",
		toolCallId: "call-b",
		isError: true,
	});
});
