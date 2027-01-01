import { expect, test } from "vite-plus/test";
import { fullStep, screenRequest } from "./mac-control";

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

test("a short first action gets its unused fields back and is held to its format", () => {
	expect(
		fullStep({
			routineEdit: true,
			action: "click",
			x: 40,
			y: 20,
			text: "Save",
		}),
	).toEqual({
		routineEdit: true,
		action: "click",
		x: 40,
		y: 20,
		x2: 0,
		y2: 0,
		text: "Save",
		exactText: false,
	});
	expect(
		fullStep({ routineEdit: true, action: "type", text: "a", exactText: true }),
	).toMatchObject({ x: 0, y2: 0, exactText: true });
	// A field the action does not use, a missing one, or an unknown action.
	for (const step of [
		{ routineEdit: true, action: "press", x: 1, y: 1, text: "tab" },
		{ routineEdit: true, action: "click", x: 40, text: "Save" },
		{ routineEdit: true, action: "click", x: 4, y: 2, x2: 0, y2: 0, text: "" },
		{ routineEdit: true, action: "recall", text: "" },
		{ routineEdit: true, action: "press", text: "tab", completes: true },
	])
		expect(fullStep(step)).toBeUndefined();
	// Only a streamed sequence asks for the short format.
	const context = {
		task: "Save it",
		frame: "current",
		width: 1280,
		height: 720,
		teach: false,
		steps: true,
		shortReplies: true,
	};
	const schema = (stream: boolean) =>
		JSON.stringify(
			screenRequest(context, undefined, stream).text.format.schema,
		);
	expect(schema(true)).toContain(
		'"anyOf":[{"type":"object","properties":{"routineEdit"',
	);
	expect(schema(false)).toBe(
		JSON.stringify(
			screenRequest({ ...context, shortReplies: false }, undefined, false).text
				.format.schema,
		),
	);
});
