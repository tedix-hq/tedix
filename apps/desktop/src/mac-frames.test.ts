import { describe, expect, test } from "bun:test";
import { type FrameTarget, screenFrames } from "./mac-frames";
import type { Glance } from "./mac-picture";
import type { Area } from "./mac-show";

const WIDTH = 64;
const HEIGHT = 48;
const target: FrameTarget = {
	display: 1,
	pid: 10,
	window: 20,
	bounds: "0,0,800,600",
};
const aim = { revision: 1, target };
/** The control a step depends on, top left. */
const control: Area = { x: 0, y: 0, width: 250, height: 250 };

/** A screen with a spinner bottom right and whatever else is `drawn`. */
function screen(
	at: number,
	drawn: { x: number; y: number }[] = [],
	width = WIDTH,
): Glance {
	const light = new Uint8Array(width * HEIGHT).fill(100);
	// The spinner turns: other points of one block every 100 ms.
	const step = Math.floor(at / 100) % 4;
	for (let i = 0; i < 3; i++) light[42 * width + 50 + step + i] = 200;
	for (const { x, y } of drawn)
		for (let dy = 0; dy < 2; dy++)
			for (let dx = 0; dx < 2; dx++) light[(y + dy) * width + x + dx] = 220;
	return { width, height: HEIGHT, light };
}

/** Feeds ten pictures a second from `from` up to `to`. */
function play(
	frames: ReturnType<typeof screenFrames>,
	from: number,
	to: number,
	draw: (at: number) => Glance = screen,
) {
	for (let at = from; at < to; at += 100) frames.observe(draw(at), at);
}

function started() {
	const frames = screenFrames();
	play(frames, 0, 2000);
	return { frames, planned: frames.planned(aim)! };
}

describe("frame identity", () => {
	test("keeps a plan while only an unrelated spinner turns", () => {
		const { frames, planned } = started();
		expect(planned.capturedAt).toBe(1900);
		play(frames, 2000, 2300);
		expect(frames.stale(planned, aim, [control])).toBeUndefined();
		// Without knowing what the step depends on, every change counts.
		expect(frames.stale(planned, aim, [])).toBe("screenChanged");
	});

	test("counts animation and changes where the step is", () => {
		const { frames, planned } = started();
		play(frames, 2000, 2200);
		// The step points into the spinning block.
		const spinner = { x: 750, y: 850, width: 150, height: 100 };
		expect(frames.stale(planned, aim, [spinner])).toBe("screenChanged");
		frames.observe(screen(2200, [{ x: 4, y: 4 }]), 2200);
		expect(frames.stale(planned, aim, [control])).toBe("screenChanged");
	});

	test("rejects new input and another or a replaced target", () => {
		const { frames, planned } = started();
		const now = (other: Partial<FrameTarget>, revision = 1) =>
			frames.stale(planned, { revision, target: { ...target, ...other } }, [
				control,
			]);
		expect(now({}, 2)).toBe("newInput");
		expect(now({ display: 2 })).toBe("otherDisplay");
		expect(now({ pid: 11 })).toBe("otherTarget");
		expect(now({ window: 21 })).toBe("otherTarget");
		expect(now({ bounds: "5,0,800,600" })).toBe("windowMoved");
		expect(now({ window: 0 })).toBe("unknownTarget");
		expect(frames.stale(planned, { revision: 1 }, [control])).toBe(
			"unknownTarget",
		);
	});

	test("rejects a plan from another picture size or stream", () => {
		const { frames, planned } = started();
		frames.observe(screen(2000, [], 80), 2000);
		// Back at the first size, it is still not the same picture stream.
		frames.observe(screen(2100), 2100);
		expect(frames.stale(planned, aim, [control])).toBe("otherDisplay");
		const other = screenFrames();
		expect(other.planned(aim)).toBeUndefined();
		play(other, 0, 2000);
		expect(other.stale(planned, aim, [control])).toBe("otherDisplay");
	});

	test("replay: plans kept and age of the picture they start from", () => {
		// A minute with a spinner, the control changing every five seconds.
		const changed = (at: number) => Math.floor(at / 5000) % 2 === 1;
		const draw = (at: number) =>
			screen(at, changed(at) ? [{ x: 4, y: 4 }] : []);
		const replay = (needs: Area[]) => {
			const frames = screenFrames();
			play(frames, 0, 2000, draw);
			let planned = frames.planned(aim)!;
			let plans = 1;
			/** Oldest picture a kept plan still stood on, in milliseconds. */
			let oldest = 0;
			/** Pictures on which a plan was kept although the control changed. */
			let outdated = 0;
			for (let at = 2000; at < 62_000; at += 100) {
				frames.observe(draw(at), at);
				if (frames.stale(planned, aim, needs)) {
					planned = frames.planned(aim)!;
					plans++;
					continue;
				}
				oldest = Math.max(oldest, at - planned.capturedAt);
				if (changed(at) !== changed(planned.capturedAt)) outdated++;
			}
			return { plans, oldest, outdated };
		};
		// One plan for each of the 12 changes, and the first one.
		expect(replay([control])).toEqual({
			plans: 13,
			oldest: 4900,
			outdated: 0,
		});
		// Every one of the 600 pictures shows the spinner elsewhere.
		expect(replay([])).toEqual({ plans: 601, oldest: 0, outdated: 0 });
	});
});
