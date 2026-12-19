import {
	createTranscriptState,
	reduceTranscript,
} from "@tedix/chat-transport/transcript-reducer";
import { expect, test } from "vite-plus/test";

test("tool activity uses tenant labels and leaves unconfigured names out of display labels", () => {
	const initial = createTranscriptState(null, {
		search_orders: { invoking: " Searching orders ", invoked: "Found orders" },
	});
	const reset = reduceTranscript(initial, {
		type: "reset",
		conversationId: "conversation",
	});
	const started = reduceTranscript(reset, {
		type: "assistant_start",
		at: 0,
	});
	const running = reduceTranscript(started, {
		type: "frame",
		at: 1,
		event: {
			kind: "chunk",
			body: {
				type: "tool-input-start",
				toolCallId: "search",
				toolName: "acme__search_orders",
			},
		},
	});
	const completed = reduceTranscript(running, {
		type: "frame",
		at: 2,
		event: {
			kind: "chunk",
			body: { type: "tool-output-available", toolCallId: "search" },
		},
	});
	const withUnconfiguredTool = reduceTranscript(completed, {
		type: "frame",
		at: 3,
		event: {
			kind: "chunk",
			body: {
				type: "tool-input-start",
				toolCallId: "other",
				toolName: "acme.private_tool",
			},
		},
	});

	expect(running.turns[0]?.activities[0]).toMatchObject({
		status: "running",
		pendingLabel: "Searching orders",
	});
	expect(withUnconfiguredTool.turns[0]?.activities).toMatchObject([
		{ id: "search", status: "completed", displayLabel: "Found orders" },
		{ id: "other", status: "running" },
	]);
	expect(
		withUnconfiguredTool.turns[0]?.activities[1]?.pendingLabel,
	).toBeUndefined();
	expect(
		withUnconfiguredTool.turns[0]?.activities[1]?.displayLabel,
	).toBeUndefined();
});
