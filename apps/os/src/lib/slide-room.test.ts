import { describe, expect, it } from "vite-plus/test";
import { slideRoom, type SlideBox } from "./slide-room";

const title = { x: 72, y: 60, width: 500, height: 56 };
const overlaps = (a: SlideBox, b: SlideBox) =>
	a.x < b.x + b.width &&
	a.x + a.width > b.x &&
	a.y < b.y + b.height &&
	a.y + a.height > b.y;

describe("slideRoom", () => {
	it("puts a chart beside short bullets and below one long line, never over them", () => {
		const bullets = { x: 110, y: 190, width: 260, height: 220 };
		const line = { x: 110, y: 190, width: 980, height: 40 };
		const chart = { width: 960, height: 480 };
		const beside = slideRoom([title, bullets], chart)!;
		expect(beside.x).toBeGreaterThan(370);
		const below = slideRoom([title, line], chart)!;
		expect(below.y).toBeGreaterThan(230);
		for (const box of [title, bullets])
			expect(overlaps(beside, box)).toBe(false);
		for (const box of [title, line]) expect(overlaps(below, box)).toBe(false);
		expect(beside.width / beside.height).toBeCloseTo(2, 1);
	});

	it("keeps a small picture at its own size and gives up on a full slide", () => {
		expect(slideRoom([title], { width: 64, height: 64 })).toMatchObject({
			width: 64,
			height: 64,
		});
		expect(
			slideRoom([{ x: 40, y: 40, width: 1100, height: 600 }], {
				width: 960,
				height: 480,
			}),
		).toBeUndefined();
	});
});
