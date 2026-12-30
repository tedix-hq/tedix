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

/** Average difference per point. The middle counts more than the background. */
const WEIGHTS = Float32Array.from({ length: (HALF * 2 + 1) ** 2 }, (_, i) => {
	const side = HALF * 2 + 1;
	const x = (i % side) - HALF;
	const y = Math.floor(i / side) - HALF;
	return Math.exp(-(x * x + y * y) / (2 * (HALF * 0.6) ** 2));
});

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
	let sum = 0;
	let weight = 0;
	for (let row = 0; row < side; row += every)
		for (let column = 0; column < side; column += every) {
			const i = row * side + column;
			sum +=
				WEIGHTS[i]! *
				Math.abs(light[(top + row) * width + left + column]! - wanted[i]!);
			weight += WEIGHTS[i]!;
		}
	return sum / weight;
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
	let speed: Spot = { x: 0, y: 0 };
	let before = at;
	let missing = 0;
	return {
		next(now, time) {
			if (missing > HIDDEN_PICTURES) return;
			if (now.width !== width || now.height !== height) {
				missing = Infinity;
				return;
			}
			const passed = Math.max(1, time - before);
			before = time;
			// Without new pictures nothing moved.
			if (passed > STILL_MS) speed = { x: 0, y: 0 };
			const expected = {
				x: spot.x + speed.x * passed,
				y: spot.y + speed.y * passed,
			};
			// Of two that look the same, the one nearer to its path.
			const cost = (x: number, y: number, every: number) => {
				const left = x - HALF;
				const top = y - HALF;
				return (
					Math.min(
						difference(now, left, top, latest, every),
						difference(now, left, top, first, every) + 2,
					) +
					Math.hypot(x - expected.x, y - expected.y) * 0.25
				);
			};
			let best = { x: 0, y: 0, cost: Infinity };
			const look = (
				centre: Spot,
				reach: number,
				step: number,
				every: number,
			) => {
				const x = Math.round(centre.x);
				const y = Math.round(centre.y);
				for (let dy = -reach; dy <= reach; dy += step)
					for (let dx = -reach; dx <= reach; dx += step) {
						const found = cost(x + dx, y + dy, every);
						if (found < best.cost) best = { x: x + dx, y: y + dy, cost: found };
					}
			};
			look(expected, REACH, 2, 2);
			const rough = best;
			best = { ...rough, cost: Infinity };
			look(rough, 2, 1, 1);
			const away = Math.hypot(best.x - expected.x, best.y - expected.y);
			if (best.cost - away * 0.25 > other) {
				missing++;
				spot = expected;
				return;
			}
			missing = 0;
			// A single picture is only exact to a point.
			const share = passed > STILL_MS ? 0 : passed / 80 < 1 ? passed / 80 : 1;
			speed = {
				x: speed.x + ((best.x - spot.x) / passed - speed.x) * share,
				y: speed.y + ((best.y - spot.y) / passed - speed.y) * share,
			};
			spot = { x: best.x, y: best.y };
			latest = piece(now, spot) ?? latest;
		},
		place(ahead = 0) {
			if (missing) return undefined;
			const x = spot.x + speed.x * ahead;
			const y = spot.y + speed.y * ahead;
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
