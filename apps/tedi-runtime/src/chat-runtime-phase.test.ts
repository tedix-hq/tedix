import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { chatTurnProbe } from "../test/tedi-do";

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
