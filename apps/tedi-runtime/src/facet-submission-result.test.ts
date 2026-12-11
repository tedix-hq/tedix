import assert from "node:assert/strict";
import { assistantMessageText } from "./facet-submission-result";

assert.equal(
	assistantMessageText([
		{ type: "text", text: "I checked the subtitle." },
		{ type: "step-start" },
		{ type: "reasoning", text: "private reasoning" },
		{ type: "text", text: "" },
		{ type: "text", text: "I found the result." },
	]),
	"I checked the subtitle.\n\nI found the result.",
);
assert.equal(
	assistantMessageText([
		{ type: "text", text: "First paragraph.\n\n" },
		{ type: "text", text: "\nSecond paragraph." },
	]),
	"First paragraph.\n\n\nSecond paragraph.",
);
