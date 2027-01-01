import { expect, test } from "bun:test";
import { proposalPictureState } from "./mac-picture";

const width = 200;
const height = 120;
type Mark = [x: number, y: number, wide: number, high: number, level: number];
function picture(...marks: Mark[]) {
	const data = new Uint8ClampedArray(width * height * 4).fill(240);
	for (const [x, y, wide, high, level] of marks)
		for (let row = y; row < y + high; row++)
			for (let column = x; column < x + wide; column++)
				data.fill(
					level,
					(row * width + column) * 4,
					(row * width + column) * 4 + 3,
				);
	return data;
}
// A seven-segment style digit: 9 is 8 without the lower left stroke.
const eight: Mark[] = [
	[60, 40, 6, 1, 225],
	[60, 45, 6, 1, 225],
	[60, 50, 6, 1, 225],
	[60, 40, 1, 11, 225],
	[65, 40, 1, 11, 225],
];
const nine: Mark[] = [...eight, [60, 46, 1, 4, 240]];
const spinner = (phase: number): Mark[] =>
	[0, 1, 2, 3].map((spoke) => [
		150 + (spoke % 2) * 10,
		20 + (spoke >> 1) * 10,
		4,
		4,
		100 + ((spoke + phase) % 4) * 30,
	]);

test("a proposal picture tolerates only noise, a text cursor and a small running animation", () => {
	const planned = picture(...eight, ...spinner(0));
	const state = (now: Mark[], later = now) => {
		const first = proposalPictureState(width, planned, picture(...now));
		const second =
			first === "unsettled"
				? proposalPictureState(
						width,
						planned,
						picture(...now),
						picture(...later),
					)
				: first;
		// Still not the planned picture after the last look.
		return second === "unsettled" ? "changed" : second;
	};
	expect(state([...eight, ...spinner(0)])).toBe("same");
	expect(
		proposalPictureState(
			width,
			planned,
			planned.map((level) => level - 1),
		),
	).toBe("same");
	expect(state([...eight, ...spinner(0), [90, 38, 1, 14, 20]])).toBe("same");
	expect(state([...eight, ...spinner(1)], [...eight, ...spinner(2)])).toBe(
		"same",
	);

	// Single pixels far apart are capture noise; two side by side are drawn.
	const speck = (x: number, y: number): Mark => [x, y, 1, 1, 236];
	const specks = [speck(10, 10), speck(40, 70), speck(120, 100)];
	expect(state([...eight, ...spinner(0), ...specks])).toBe("same");
	expect(state([...eight, ...spinner(0), ...specks, speck(41, 71)])).toBe(
		"changed",
	);

	// Two levels are not visible; a faint hairline is a window edge. A dark
	// line of the same shape is an underline or a rule that was drawn.
	expect(state([...eight, ...spinner(0), [20, 100, 30, 6, 238]])).toBe("same");
	expect(state([...eight, ...spinner(0), [20, 100, 90, 1, 233]])).toBe("same");
	expect(state([...eight, ...spinner(0), [20, 100, 90, 1, 120]])).toBe(
		"changed",
	);

	// A wide text cursor that is gone a moment later was blinking.
	expect(
		state(
			[...eight, ...spinner(0), [90, 38, 6, 16, 20]],
			[...eight, ...spinner(0)],
		),
	).toBe("same");
	// A spinner and a blinking cursor near each other are still two things
	// that run on their own; a digit that changed beside them is not.
	expect(
		state(
			[...eight, ...spinner(1), [150, 50, 6, 16, 20]],
			[...eight, ...spinner(2)],
		),
	).toBe("same");
	expect(
		state(
			[...nine, ...spinner(1), [150, 50, 6, 16, 20]],
			[...nine, ...spinner(2)],
		),
	).toBe("changed");
	// The same bar staying is a typed letter.
	expect(state([...eight, ...spinner(0), [90, 38, 6, 16, 20]])).toBe("changed");

	expect(state([...nine, ...spinner(0)])).toBe("changed");
	// A change that happens while something else is animating still counts.
	expect(state([...nine, ...spinner(1)], [...nine, ...spinner(2)])).toBe(
		"changed",
	);
	// A label replaced where the cursor was is wider than a cursor.
	expect(state([...eight, ...spinner(0), [90, 38, 9, 14, 20]])).toBe("changed");
	// A thin stroke with gaps, like "i" or "!", is not a cursor.
	expect(
		state([...eight, ...spinner(0), [90, 38, 1, 3, 20], [90, 43, 1, 9, 20]]),
	).toBe("changed");
	// A wide moving area, like a progress bar or video, is left to a new plan.
	expect(
		state(
			[...eight, ...spinner(0), [20, 90, 80, 4, 90]],
			[...eight, ...spinner(0), [20, 90, 90, 4, 90]],
		),
	).toBe("changed");
	expect(proposalPictureState(width, planned, planned.subarray(4))).toBe(
		"changed",
	);
});
