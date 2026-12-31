import { expect, test } from "bun:test";
import { turnTiming } from "./mac-turn-timing";

function clock() {
	let now = 0;
	return { now: () => now, advance: (ms: number) => (now += ms) };
}

test("writes one timing line with only phase names and durations", () => {
	const lines: string[] = [];
	const time = clock();
	const timing = turnTiming((line) => lines.push(line), time.now);
	timing.start("speech");
	time.advance(120);
	timing.stop("speech");
	timing.start("planning");
	time.advance(800.4);
	timing.stop("planning");
	timing.finish("done");
	expect(lines).toEqual([
		"Control Mac timing: speech 120 ms, planning 800 ms; done",
	]);
});

test("closes phases still open when the turn ends", () => {
	const lines: string[] = [];
	const time = clock();
	const timing = turnTiming((line) => lines.push(line), time.now);
	timing.start("review");
	time.advance(50);
	timing.finish("cancelled");
	expect(lines).toEqual(["Control Mac timing: review 50 ms; cancelled"]);
});

test("writes nothing for a turn with no timed phase", () => {
	const lines: string[] = [];
	const timing = turnTiming((line) => lines.push(line), clock().now);
	timing.finish("timeout");
	timing.stop("dispatch");
	expect(lines).toEqual([]);
});

test("times a promise and keeps its result", async () => {
	const lines: string[] = [];
	const time = clock();
	const timing = turnTiming((line) => lines.push(line), time.now);
	const value = await timing.time(
		"dispatch",
		Promise.resolve().then(() => {
			time.advance(30);
			return "ok";
		}),
	);
	expect(value).toBe("ok");
	timing.finish("done");
	expect(lines).toEqual(["Control Mac timing: dispatch 30 ms; done"]);
});

test("a second start keeps the first start time", () => {
	const lines: string[] = [];
	const time = clock();
	const timing = turnTiming((line) => lines.push(line), time.now);
	timing.start("speech");
	time.advance(10);
	timing.start("speech");
	time.advance(10);
	timing.stop("speech");
	timing.finish("done");
	expect(lines).toEqual(["Control Mac timing: speech 20 ms; done"]);
});
