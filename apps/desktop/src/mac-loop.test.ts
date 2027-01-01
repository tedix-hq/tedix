import { expect, test } from "bun:test";
import { macLoops } from "./mac-loop";

const size = { width: 200, height: 200 };
// The picture is named by how many of its pixels differ from a blank one.
const loops = macLoops((frame) => {
	const pixels = new Uint8Array(size.width * size.height * 4);
	pixels.fill(255, 100_000, 100_000 + Number(frame) * 4);
	return { pixels, ...size };
});
const click = {
	action: "click" as const,
	text: "",
	x: 500,
	y: 500,
	x2: 0,
	y2: 0,
};
const step = (
	frame: string,
	action: Parameters<typeof loops.check>[1]["action"] = click,
) => ({
	window: 30,
	frame,
	pointers: [],
	action,
});

test("the same button again on a changed screen is not going round", () => {
	// A calculator key, or Next through pages.
	for (const frame of ["0", "40", "80", "120"]) {
		expect(loops.check("pages", step(frame))).toBeUndefined();
		loops.sent("pages", step(frame), false);
	}
});

test("a third time from the same screen warns, then stops, until something is entered", () => {
	const task = "round";
	for (const frame of ["0", "3"]) loops.sent(task, step(frame), false);
	expect(loops.check(task, step("0"))).toBe("warn");
	expect(loops.check(task, step("0"))).toBe("stop");
	loops.sent(
		task,
		step("0", { ...click, action: "type", text: "secret" }),
		false,
	);
	expect(loops.check(task, step("0"))).toBeUndefined();
	expect(loops.history(task)).toContain("typed text");
	expect(loops.history(task)).not.toContain("secret");
	expect(loops.history("another")).toBeUndefined();
});
