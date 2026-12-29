import { expect, test } from "bun:test";
import { parseAction, repeatsInput, windowAction } from "./mac-control";

test("reject actions outside the display and text that could submit a form or disguise a launch", () => {
	const base = {
		action: "drag" as const,
		x: 0,
		y: 500,
		x2: 999,
		y2: 999,
		text: "",
	};
	expect(parseAction(base)).toEqual(base);
	expect(parseAction({ ...base, x2: 1000 })).toBeUndefined();
	expect(
		parseAction({ ...base, action: "type", text: "send\n" }),
	).toBeUndefined();
	expect(
		parseAction({ ...base, action: "open_app", text: "-a Calculator" }),
	).toBeUndefined();
	expect(
		parseAction({ ...base, action: "open_app", text: "App\u202efoo" }),
	).toBeUndefined();
});

test("a slightly shifted repeat click needs renewed permission", () => {
	const click = {
		action: "click" as const,
		x: 500,
		y: 500,
		x2: 0,
		y2: 0,
		text: "",
	};
	expect(repeatsInput(click, { ...click, y: 480 })).toBe(true);
	expect(repeatsInput(click, { ...click, x: 700 })).toBe(false);
});

test("map both drag endpoints and reject actions outside a shared window's display", () => {
	const drag = {
		action: "drag" as const,
		x: 0,
		y: 0,
		x2: 500,
		y2: 500,
		text: "",
	};
	const display = { x: 0, y: 0, width: 1000, height: 1000 };
	const rect = { x: 100, y: 200, width: 600, height: 400 };
	expect(windowAction(drag, rect, display)).toMatchObject({
		x: 100,
		y: 200,
		x2: 400,
		y2: 400,
	});
	expect(windowAction(drag, { ...rect, x: 800 }, display)).toBeUndefined();
	expect(
		windowAction(
			{ ...drag, action: "open_app", text: "Finder" },
			rect,
			display,
		),
	).toBeUndefined();
});
