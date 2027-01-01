import { expect, test } from "vite-plus/test";
import {
	MAX_DRAWING_LABEL_LENGTH,
	MAX_DRAWING_POINTS,
	screenDrawingSchema,
	screenRequest,
	screenStepFormat,
} from "./mac-control";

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

const screen = {
	task: "Show me where to look",
	frame: "current",
	width: 80,
	height: 60,
	teach: true,
	steps: true,
};

test("only opted-in requests change the plan format, including teaching plans", () => {
	for (const teach of [false, true]) {
		for (const stream of [false, true]) {
			const context = { ...screen, teach };
			const legacy = screenRequest(context, undefined, stream);
			expect(
				JSON.stringify(
					screenRequest({ ...context, drawings: false }, undefined, stream),
				),
			).toBe(JSON.stringify(legacy));
			expect(legacy.text.format.schema.required).not.toContain("drawings");
			const enabled = screenRequest(
				{ ...context, drawings: true },
				undefined,
				stream,
			);
			const expected = stream ? ["step", "drawings"] : ["drawings"];
			if (!teach) expected.push("then");
			expect(
				enabled.text.format.schema.required.slice(-expected.length),
			).toEqual(expected);
			expect(enabled.instructions).toContain("they send no input");
		}
	}
});

test("uses picture pixels for hosted drawings and the normalized scale for local drawings", () => {
	const shape = { kind: "label", id: "target", x: 79, y: 59, text: "Settings" };
	const hosted = screenDrawingSchema(screen);
	const local = screenDrawingSchema(screen, true);
	expect(hosted.safeParse(shape).success).toBe(true);
	expect(hosted.safeParse({ ...shape, x: 80 }).success).toBe(false);
	expect(hosted.safeParse({ ...shape, y: -1 }).success).toBe(false);
	expect(local.safeParse({ ...shape, x: 999, y: 999 }).success).toBe(true);
	expect(local.safeParse({ ...shape, y: 1000 }).success).toBe(false);
	expect(
		hosted.safeParse({
			...shape,
			text: "x".repeat(MAX_DRAWING_LABEL_LENGTH + 1),
		}).success,
	).toBe(false);
	expect(hosted.safeParse({ ...shape, colour: "#123456aa" }).success).toBe(
		true,
	);
	expect(hosted.safeParse({ ...shape, colour: "red" }).success).toBe(false);
	const stroke = {
		kind: "polyline",
		id: "stroke",
		points: [
			{ x: 1, y: 2 },
			{ x: 3, y: 4 },
		],
	};
	expect(hosted.safeParse(stroke).success).toBe(true);
	expect(
		hosted.safeParse({
			...stroke,
			points: Array(MAX_DRAWING_POINTS + 1).fill(stroke.points[0]),
		}).success,
	).toBe(false);

	const format = screenStepFormat({ ...screen, drawings: true }, false, true);
	expect(format.properties).toMatchObject({
		drawings: {
			items: {
				anyOf: expect.arrayContaining([
					expect.objectContaining({
						properties: expect.objectContaining({
							x: expect.objectContaining({ maximum: 999 }),
							y: expect.objectContaining({ maximum: 999 }),
						}),
					}),
				]),
			},
		},
	});
});
