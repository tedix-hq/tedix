import { expect, test } from "vite-plus/test";
import { screenRequest } from "./mac-control";

test("keeps subsecond observations distinct and in capture order before the live target", () => {
	const recent = [
		{ frame: "second", ageMs: 120 },
		{ frame: "first", ageMs: 410 },
	];
	const request = screenRequest({
		task: "Find the document I just previewed",
		frame: "current",
		recent,
		history: [],
		width: 1280,
		height: 720,
		teach: false,
	});
	const content = request.input[0]!.content;
	expect(content.slice(1)).toMatchObject([
		{ text: expect.stringContaining("410 ms") },
		{ image_url: "first" },
		{ text: expect.stringContaining("120 ms") },
		{ image_url: "second" },
		{ type: "input_text" },
		{ image_url: "current", detail: "original" },
	]);
	expect(recent[0]!.frame).toBe("second");
});
