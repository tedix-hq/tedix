import { expect, test } from "bun:test";
import { follow, followedPosition } from "./mac-follow";
import type { Glance } from "./mac-picture";

/** Cups that look the same, on a striped table. */
function table(cups: { x: number; y: number }[], wall?: number): Glance {
	const width = 480;
	const height = 270;
	const light = new Uint8Array(width * height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			let shade = 60 + ((x >> 4) % 2) * 12 + (y % 9);
			for (const cup of cups) {
				const dx = Math.abs(x - cup.x);
				const dy = y - cup.y;
				if (dy > -16 && dy < 16 && dx < 10 + dy / 4)
					shade = dy < -10 ? 240 : 150 + dx * 4;
			}
			if (wall !== undefined && Math.abs(x - wall) < 14) shade = 20;
			light[y * width + x] = shade;
		}
	return { width, height, light };
}
const place = (x: number, y: number) => ({
	x: (x * 1000) / 480,
	y: (y * 1000) / 270,
});

test("follows one cup while it changes places with another", () => {
	// Half a circle in a second, at 30 pictures a second.
	const at = (ms: number) => {
		const turn = (Math.min(ms, 1000) / 1000) * Math.PI;
		const x = Math.cos(turn) * 60;
		const y = Math.sin(turn) * 34;
		return {
			ours: { x: 200 - x, y: 140 - y },
			other: { x: 200 + x, y: 140 + y },
		};
	};
	const picture = (ms: number) =>
		table([at(ms).ours, at(ms).other, { x: 380, y: 140 }]);
	const cup = follow(picture(0), place(140, 140), 0)!;
	for (let ms = 33; ms <= 1300; ms += 33) {
		cup.next(picture(ms), ms);
		// Where it will be when the click arrives.
		const ahead = at(ms + 100).ours;
		const found = cup.place(100)!;
		const off = Math.hypot(
			(found.x * 480) / 1000 - ahead.x,
			(found.y * 270) / 1000 - ahead.y,
		);
		// Nobody can know that it stops at 1000.
		if (ms > 200 && ms < 900) expect(off).toBeLessThan(9);
	}
	expect(cup.place()!.x).toBeCloseTo(place(260, 140).x, -1);
});

test("says nothing while it is hidden, gone or never was there", () => {
	const scene = (x: number, wall?: number) => table([{ x, y: 140 }], wall);
	const cup = follow(scene(100), place(100, 140), 0)!;
	const seen: (number | undefined)[] = [];
	for (let i = 1; i <= 20; i++) {
		cup.next(scene(100 + i * 6, 160), i * 33);
		const found = cup.place();
		seen.push(found && Math.round((found.x * 480) / 1000));
	}
	expect(seen[1]).toBe(112);
	expect(seen).toContain(undefined);
	expect(seen.at(-1)).toBe(220);
	for (let i = 21; i < 60; i++) cup.next(table([]), i * 33);
	expect(cup.place()).toBeUndefined();
	expect(follow(table([]), place(300, 60), 0)).toBeUndefined();
});

test("a sudden jump and then a still screen do not send it away", () => {
	const scene = (y: number) => table([{ x: 200, y }]);
	const cup = follow(scene(100), place(200, 100), 0)!;
	cup.next(scene(125), 16);
	for (const at of [520, 1020, 1520]) cup.next(scene(125), at);
	// Now to a part of a point, so not exactly the same number.
	const found = cup.place(100)!;
	expect(found.x).toBeCloseTo(place(200, 125).x, 0);
	expect(found.y).toBeCloseTo(place(200, 125).y, 0);
});

test("keeps following through missed pictures and a dimmed screen", () => {
	// A busy Mac misses pictures for 200 ms while it moves, then the screen dims.
	const scene = (ms: number) => {
		const picture = table([{ x: 60 + ms * 0.22, y: 140 }]);
		if (ms > 1000) picture.light = picture.light.map((shade) => shade * 0.7);
		return picture;
	};
	const cup = follow(scene(0), place(60, 140), 0)!;
	for (let ms = 33; ms <= 1400; ms += 33) {
		if (ms > 500 && ms < 700) continue;
		cup.next(scene(ms), ms);
		if (ms < 200) continue;
		const found = cup.place(100)!;
		expect(
			Math.abs((found.x * 480) / 1000 - (60 + (ms + 100) * 0.22)),
		).toBeLessThan(3);
	}
});

test("the local planner can reuse the tracked point without scaling it twice", () => {
	const point = { x: 500, y: 512 };
	expect(followedPosition(point)).toContain("x 500, y 512");
	expect(followedPosition(point, { width: 1366, height: 768 })).toContain(
		"x 683, y 393",
	);
});
