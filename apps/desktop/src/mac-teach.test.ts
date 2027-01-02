import { expect, test } from "bun:test";
import { macCallout } from "./mac-callout";
import type { Place } from "./mac-picture";
import { keepPointing } from "./mac-teach";

/** Runs it over where the target is at each 100 ms, until that list ends. */
async function point(
	places: (Place | undefined)[],
	ready?: (step: number) => boolean,
	doubtful?: (step: number) => boolean,
) {
	const moves: (Place | "gone")[] = [];
	const controller = new AbortController();
	let time = 0;
	await keepPointing({
		from: { x: 500, y: 500 },
		place: () => places[time / 100],
		move: (to) => void moves.push(to),
		gone: () => void moves.push("gone"),
		signal: controller.signal,
		ready: ready && (() => ready(time / 100)),
		doubtful: doubtful && (() => doubtful(time / 100)),
		now: () => time,
		wait: async (ms) => {
			time += ms;
			if (time / 100 >= places.length) controller.abort();
		},
	});
	return moves;
}

test("the callout goes with a list that scrolls and stays put on a still one", async () => {
	const still = { x: 500, y: 500 };
	expect(await point(Array(20).fill(still))).toEqual([]);
	// A row that scrolls up, hides behind a tooltip for a moment and stops.
	const scrolled = [
		still,
		{ x: 500, y: 460 },
		undefined,
		undefined,
		{ x: 500, y: 400 },
		{ x: 501, y: 401 },
	];
	expect(await point(scrolled)).toEqual([
		{ x: 500, y: 460 },
		{ x: 500, y: 400 },
	]);
});

test("a target that closed takes its callout away once, and nothing moves after", async () => {
	const menu = { x: 300, y: 200 };
	const gone: undefined[] = Array(12).fill(undefined);
	expect(await point([menu, ...gone, menu, menu])).toEqual([menu, "gone"]);
	// It could never be followed, such as on a plain area: the callout stays.
	expect(await point(gone)).toEqual([]);
	// The first replay can already show a different row under the callout.
	expect(await point(gone, undefined, () => true)).toEqual(["gone"]);
	// A long interruption counts neither as target motion nor disappearance.
	const ready = (step: number) => step === 0 || step >= 13;
	const other = { x: 800, y: 700 };
	expect(await point([menu, ...gone.slice(0, 11), other, menu], ready)).toEqual(
		[menu],
	);
	// Once the picture is usable again, a real disappearance still counts.
	expect(await point([menu, ...gone, ...gone], ready)).toEqual([menu, "gone"]);
});

test("a callout keeps a whole step readable and stays on the screen", () => {
	const area = { x: 0, y: 0, width: 800, height: 600 };
	const panel = { x: 0, y: 500, width: 200, height: 100 };
	const html = (text: string, x = 400) =>
		macCallout({ x, y: 300, width: 36, height: 36 }, text, area, panel)!.html;
	const step = "Open the File menu, then choose Export as PDF";
	expect(html(step)).toContain(`>${step}</div>`);
	expect(
		html("Choose the third option in the list that opens below this button"),
	).toContain(">Choose the third option in the list that opens below…</div>");
	// At the right edge it goes to the left of the target.
	const { bounds } = macCallout(
		{ x: 760, y: 300, width: 36, height: 36 },
		step,
		area,
		panel,
	)!;
	expect(bounds.x + bounds.width).toBeLessThanOrEqual(760);
	expect(bounds.x).toBeGreaterThanOrEqual(0);
});
