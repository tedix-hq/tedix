import { expect, test } from "bun:test";
import { parseAction, repeatsInput } from "./mac-control";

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
