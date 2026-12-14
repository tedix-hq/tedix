import assert from "node:assert/strict";
import { sanitizeChatAttachments } from "./chat-attachments";

for (const input of [
	undefined,
	null,
	{},
	[],
	[null, {}, { type: "video", content: "x" }],
]) {
	assert.equal(sanitizeChatAttachments(input), undefined);
}
assert.deepEqual(
	sanitizeChatAttachments([
		{
			type: "audio",
			content: "a",
			fileName: "voice.wav",
			mimeType: "audio/wav",
			extra: true,
		},
		{ type: "image", content: "i", fileName: 12 },
		{ type: "file", content: "f", mimeType: null },
		{ type: "file", content: "" },
	]),
	[
		{
			type: "audio",
			content: "a",
			fileName: "voice.wav",
			mimeType: "audio/wav",
		},
		{ type: "image", content: "i", fileName: "", mimeType: "" },
		{ type: "file", content: "f", fileName: "", mimeType: "" },
	],
);
// The cap applies before validation, so invalid entries still consume slots.
assert.equal(
	sanitizeChatAttachments([
		...Array(8).fill(null),
		{ type: "file", content: "x" },
	]),
	undefined,
);
assert.equal(
	sanitizeChatAttachments(Array(10).fill({ type: "file", content: "x" }))
		?.length,
	8,
);
