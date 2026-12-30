import type { Glance, Place } from "./mac-picture";

/**
 * Follows what a step points at while the model still thinks about it, so that
 * a click lands where the thing is now. Everything happens on this Mac.
 */

/** Half the side of the piece of picture to look for, in points. */
const HALF = 12;
/** How far it can get between two pictures. */
const REACH = 34;
/** Pictures without it, such as while it is behind something. */
const HIDDEN_PICTURES = 12;
const STILL_MS = 120;
/** Fewer than this between light and dark, and there is nothing to follow. */
const PLAIN = 14;
/** How much of a change in shade of the whole piece counts. */
const SHADE = 0.1;
/** Larger changes in shade must still contribute to the mismatch. */
const MAX_SHADE_SHIFT = 48;
/** Further than this from its path, and it has changed its course. */
const JOLT = 6;
/** Pictures in which something may pass in front of it. */
const COVERED_PICTURES = 2;
/** Speed and its change settle over about this long. */
const SPEED_MS = 60;
const PUSH_MS = 55;
/** Avoid inferring a large initial speed from a small timestamp difference. */
const FIRST_SPEED_MS = 16;
/** A curve is only known for this far ahead. */
const CURVE_MS = 150;

interface Spot {
	x: number;
	y: number;
}

function piece(picture: Glance, { x, y }: Spot): Float32Array | undefined {
	const { width, height, light } = picture;
	const left = Math.round(x) - HALF;
	const top = Math.round(y) - HALF;
	const side = HALF * 2 + 1;
	if (left < 0 || top < 0 || left + side > width || top + side > height)
		return undefined;
	const found = new Float32Array(side * side);
	for (let row = 0; row < side; row++)
		for (let column = 0; column < side; column++)
			found[row * side + column] = light[(top + row) * width + left + column]!;
	return found;
}

/** The middle counts more than the background. */
const WEIGHTS = Float32Array.from({ length: (HALF * 2 + 1) ** 2 }, (_, i) => {
	const side = HALF * 2 + 1;
	const x = (i % side) - HALF;
	const y = Math.floor(i / side) - HALF;
	return Math.exp(-(x * x + y * y) / (2 * (HALF * 0.6) ** 2));
});

/**
 * How unlike the piece the picture is there, per point. The whole piece
 * getting lighter or darker counts little: screens dim and fade.
 */
function difference(
	picture: Glance,
	left: number,
	top: number,
	wanted: Float32Array,
	every: number,
): number {
	const { width, height, light } = picture;
	const side = HALF * 2 + 1;
	if (left < 0 || top < 0 || left + side > width || top + side > height)
		return Infinity;
	let shade = 0;
	let weight = 0;
	for (let row = 0; row < side; row += every)
		for (let column = 0; column < side; column += every) {
			const i = row * side + column;
			shade +=
				WEIGHTS[i]! *
				(light[(top + row) * width + left + column]! - wanted[i]!);
			weight += WEIGHTS[i]!;
		}
	shade = Math.max(-MAX_SHADE_SHIFT, Math.min(MAX_SHADE_SHIFT, shade / weight));
	let sum = 0;
	for (let row = 0; row < side; row += every)
		for (let column = 0; column < side; column += every) {
			const i = row * side + column;
			sum +=
				WEIGHTS[i]! *
				Math.abs(
					light[(top + row) * width + left + column]! - wanted[i]! - shade,
				);
		}
	return sum / weight + Math.abs(shade) * SHADE;
}

/** Between two points: where the three differences are lowest. */
function between(before: number, here: number, after: number): number {
	const slope = Math.max(before, after) - here;
	if (!(slope > 0) || !Number.isFinite(slope)) return 0;
	return Math.max(-0.5, Math.min(0.5, (before - after) / (2 * slope)));
}

/** How much light and dark differ in the piece. */
function contrast(wanted: Float32Array): number {
	let mean = 0;
	for (const point of wanted) mean += point / wanted.length;
	let spread = 0;
	for (const point of wanted) spread += Math.abs(point - mean) / wanted.length;
	return spread;
}

export interface Follow {
	/** The next picture and when it was taken, in milliseconds. */
	next(picture: Glance, at: number): void;
	/** Where it is `ahead` milliseconds after the last picture, if known. */
	place(ahead?: number): Place | undefined;
}

/** Follows what is at `place` in `picture`. Nothing if it is a plain area. */
export function follow(
	picture: Glance,
	place: Place,
	at: number,
): Follow | undefined {
	const { width, height } = picture;
	let spot: Spot = {
		x: (place.x * width) / 1000,
		y: (place.y * height) / 1000,
	};
	const first = piece(picture, spot);
	if (!first) return undefined;
	const detail = contrast(first);
	if (detail < PLAIN) return undefined;
	/** More than this, and it is something else. */
	const other = Math.max(10, detail * 0.55);
	let latest = first;
	/** How far the middle of it is from the middle of `latest`. */
	let slip: Spot = { x: 0, y: 0 };
	let speed: Spot = { x: 0, y: 0 };
	/** How its speed changes: it falls, turns or brakes. */
	let push: Spot = { x: 0, y: 0 };
	let before = at;
	let missing = 0;
	let covered = 0;
	return {
		next(now, time) {
			if (missing > HIDDEN_PICTURES) return;
			if (now.width !== width || now.height !== height) {
				missing = Infinity;
				return;
			}
			const passed = Math.max(1, time - before);
			const firstStep = before === at && passed >= FIRST_SPEED_MS;
			before = time;
			// Pictures were missed, or nothing moved. Both are looked for.
			const gap = passed > STILL_MS;
			const curve = gap ? 0 : (passed * passed) / 2;
			const onward = {
				x: spot.x + speed.x * passed + push.x * curve,
				y: spot.y + speed.y * passed + push.y * curve,
			};
			const near = (wanted: Float32Array, x: number, y: number, every = 1) =>
				difference(now, x - HALF, y - HALF, wanted, every);
			/** The best place around where it is expected. */
			const look = (expected: Spot) => {
				// Of two that look the same, prefer the one nearer to its path.
				// Favor the original patch slightly to limit drift.
				const cost = (x: number, y: number, every: number) =>
					Math.min(near(latest, x, y, every) + 1, near(first, x, y, every)) +
					Math.hypot(x - expected.x, y - expected.y) * 0.25;
				let best = { x: 0, y: 0, cost: Infinity };
				const around = (centre: Spot, reach: number, step: number) => {
					const x = Math.round(centre.x);
					const y = Math.round(centre.y);
					for (let dy = -reach; dy <= reach; dy += step)
						for (let dx = -reach; dx <= reach; dx += step) {
							const found = cost(x + dx, y + dy, step);
							if (found < best.cost)
								best = { x: x + dx, y: y + dy, cost: found };
						}
				};
				around(expected, REACH, 2);
				const rough = best;
				best = { ...rough, cost: Infinity };
				around(rough, 2, 1);
				const away = Math.hypot(best.x - expected.x, best.y - expected.y);
				return { ...best, alike: best.cost - away * 0.25 };
			};
			let best = look(gap ? spot : onward);
			if (gap && (speed.x || speed.y)) {
				const moved = look(onward);
				if (moved.alike < best.alike) best = moved;
			}
			if (best.alike > other) {
				missing++;
				push = { x: 0, y: 0 };
				if (!gap) spot = onward;
				return;
			}
			missing = 0;
			// Between the points, and back onto the first picture of it when
			// that still fits, so that small errors do not add up.
			const fine = (wanted: Float32Array, { x, y }: Spot): Spot => ({
				x:
					x +
					between(
						near(wanted, x - 1, y),
						near(wanted, x, y),
						near(wanted, x + 1, y),
					),
				y:
					y +
					between(
						near(wanted, x, y - 1),
						near(wanted, x, y),
						near(wanted, x, y + 1),
					),
			});
			let same = { x: best.x, y: best.y, cost: Infinity };
			for (let dy = -2; dy <= 2; dy++)
				for (let dx = -2; dx <= 2; dx++) {
					const found = near(first, best.x + dx, best.y + dy);
					if (found < same.cost)
						same = { x: best.x + dx, y: best.y + dy, cost: found };
				}
			let found = fine(first, same);
			if (same.cost > other / 2) {
				found = fine(latest, best);
				found = { x: found.x + slip.x, y: found.y + slip.y };
			}
			const off = { x: found.x - onward.x, y: found.y - onward.y };
			const jolt = Math.hypot(off.x, off.y) > JOLT;
			// Off its path and not quite like it: something is in front of it,
			// for a moment.
			covered = jolt && !gap && best.alike > other / 3 ? covered + 1 : 0;
			if (covered && covered <= COVERED_PICTURES) push = { x: 0, y: 0 };
			else if (gap || jolt || firstStep) {
				// Start with measured speed when there is no useful prior motion.
				speed = {
					x: (found.x - spot.x) / passed,
					y: (found.y - spot.y) / passed,
				};
				push = { x: 0, y: 0 };
			} else {
				// A single picture is only exact to a point. Keep acceleration
				// correction bounded even when two frame times are very close.
				const share = Math.min(1, passed / SPEED_MS);
				const bend = 2 / (passed + PUSH_MS) ** 2;
				speed = {
					x: speed.x + push.x * passed + (off.x / passed) * share,
					y: speed.y + push.y * passed + (off.y / passed) * share,
				};
				push = { x: push.x + off.x * bend, y: push.y + off.y * bend };
			}
			spot = found;
			const cut = { x: Math.round(spot.x), y: Math.round(spot.y) };
			const taken = piece(now, cut);
			if (taken) {
				latest = taken;
				slip = { x: spot.x - cut.x, y: spot.y - cut.y };
			}
		},
		place(ahead = 0) {
			if (missing) return undefined;
			const curve = Math.min(ahead, CURVE_MS) ** 2 / 2;
			const x = spot.x + speed.x * ahead + push.x * curve;
			const y = spot.y + speed.y * ahead + push.y * curve;
			return x < 0 || y < 0 || x > width || y > height
				? undefined
				: { x: (x * 1000) / width, y: (y * 1000) / height };
		},
	};
}

/** History must use the same units as the next action. Only remote planners use pixels. */
export function followedPosition(
	point: Place,
	frame?: { width: number; height: number },
) {
	if (!frame)
		return `x ${Math.min(999, Math.round(point.x))}, y ${Math.min(999, Math.round(point.y))} on the 0–999 scale`;
	return `x ${Math.round((point.x * frame.width) / 1000)}, y ${Math.round((point.y * frame.height) / 1000)} of this ${frame.width} by ${frame.height} picture`;
}
