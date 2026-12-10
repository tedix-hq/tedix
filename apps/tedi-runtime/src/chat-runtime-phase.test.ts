import assert from "node:assert/strict";
import { chatTurnProbe } from "../test/tedi-do";
import { createRuntimePhaseTracker } from "./chat-runtime-phase";

const phases = (chunks: Record<string, unknown>[]): string[] => {
	const tracker = createRuntimePhaseTracker();
	const out = [tracker.start().phase];
	for (const chunk of chunks) {
		const phase = tracker.read(JSON.stringify(chunk));
		if (phase) out.push(phase.phase);
	}
	return out;
};

// Narrate-then-act: generating precedes the tool, and returns after it.
assert.deepEqual(
	phases([
		{ type: "text-start" },
		{ type: "text-delta", delta: "Let me check" },
		{ type: "tool-input-start", toolName: "search_orders" },
		{ type: "text-start" },
		{ type: "text-delta", delta: "Done" },
	]),
	["planning", "generating", "using_tool", "generating"],
);

// No text-start frame: the first delta stamps generating, later ones do not.
assert.deepEqual(
	phases([
		{ type: "text-delta", delta: "a" },
		{ type: "text-delta", delta: "b" },
	]),
	["planning", "generating"],
);
assert.equal(createRuntimePhaseTracker().read("not-json"), null);

// A streamed turn stamps phases only through the tracker: preparing and
// finalizing bracket the tracker's planning → using_tool → generating.
{
	const probe = chatTurnProbe({
		async facetTurn(input) {
			for (const chunk of [
				{ type: "start" },
				{ type: "tool-input-start", toolName: "search_orders" },
				{ type: "text-start" },
				{ type: "text-delta", delta: "Found 3" },
			]) {
				input.onChunk(JSON.stringify(chunk));
			}
			input.onDelta("Found 3");
			return { assistantText: "Found 3" };
		},
	});
	const { frames } = await probe.run({ text: "find orders" });
	assert.deepEqual(
		frames
			.filter((frame) => frame.kind === "phase")
			.map((frame) => frame.phase),
		["preparing_context", "planning", "using_tool", "generating", "finalizing"],
	);
}
