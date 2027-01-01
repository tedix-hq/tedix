import type { Glance } from "./mac-picture";

/**
 * Tells look-alikes apart by what is around them. A button that moved with its
 * window keeps its neighbours; the button beside it has others.
 */

interface Spot {
	x: number;
	y: number;
}

/** Half the side of the surroundings, in points of the small picture. */
const AROUND = 48;
/** The part in the middle that is the thing itself. */
const MIDDLE = 10;
/** From here on it is not the thing, so it can say which one the thing is. */
const BESIDE = 18;
/** A point this unlike the ones beside it marks a letter or an outline. */
const MARK = 20;
/** What scaling and noise can add to a shade. */
const SLACK = 10;
const MARKS = 200;
const MIN_MARKS = 40;
const MIN_MIDDLE = 6;
/** This part of the marks may be different, all around and in the middle. */
const OFF = 0.12;
const MIDDLE_OFF = 0.2;
/** A few marks rule out nearly every place, far faster than all of them. */
const PROBES = 16;
const PROBES_OFF = 5;
/** How far from where it was expected it is looked for. Further is lost. */
const FAR = 100;

/** Less than this is not the screen dimming or brightening. */
const DIMMED = 0.05;

const brightness = ({ light }: Glance) => {
	let sum = 0;
	for (let i = 0; i < light.length; i += 7) sum += light[i]!;
	return sum;
};

/** A shade at a mark, anywhere within half a point of it. */
interface Mark extends Spot {
	low: number;
	high: number;
}

function mark({ width, light }: Glance, x: number, y: number) {
	const i = y * width + x;
	const here = light[i]!;
	let low = here;
	let high = here;
	let steps = 0;
	for (const beside of [i - 1, i + 1, i - width, i + width]) {
		steps = Math.max(steps, Math.abs(light[beside]! - here));
		const halfway = (here + light[beside]!) / 2;
		low = Math.min(low, halfway);
		high = Math.max(high, halfway);
	}
	return { steps, low: low - SLACK, high: high + SLACK };
}

function marks(picture: Glance, centre: Spot, reach: number): Mark[] {
	const { width, height } = picture;
	const found: Mark[] = [];
	for (let dy = -reach; dy <= reach; dy++)
		for (let dx = -reach; dx <= reach; dx++) {
			const x = centre.x + dx;
			const y = centre.y + dy;
			if (x < 1 || y < 1 || x > width - 2 || y > height - 2) continue;
			const { steps, low, high } = mark(picture, x, y);
			if (steps >= MARK) found.push({ x: dx, y: dy, low, high });
		}
	return found;
}

/** Evenly fewer, so that no corner counts for more than another. */
const thinned = (all: Mark[], most: number) => {
	const every = Math.max(1, all.length / most);
	return all.filter((_, i) => Math.floor(i % every) === 0);
};

/** Softened, a move by part of a point changes less. */
function soft({ width, height, light }: Glance): Glance {
	const across = new Uint8Array(light);
	for (let y = 0; y < height; y++)
		for (let i = y * width + 1; i < (y + 1) * width - 1; i++)
			across[i] = (light[i - 1]! + 2 * light[i]! + light[i + 1]!) / 4;
	const both = new Uint8Array(across);
	for (let i = width; i < both.length - width; i++)
		both[i] = (across[i - width]! + 2 * across[i]! + across[i + width]!) / 4;
	return { width, height, light: both };
}

export function surroundings(sharp: Glance, home: Spot) {
	const first = soft(sharp);
	const soften = new WeakMap<Glance, Glance>();
	const bright = brightness(first);
	/** A dimmed screen is brought back to how bright it was. */
	const seen = (now: Glance) => {
		let got = soften.get(now);
		if (got) return got;
		got = soft(now);
		const dim = brightness(got) / bright;
		if (Math.abs(dim - 1) > DIMMED && dim > 0.5 && dim < 1.5)
			got.light = got.light.map((shade) => Math.min(255, shade / dim));
		soften.set(now, got);
		return got;
	};
	const { width, height } = first;
	const centre = { x: Math.round(home.x), y: Math.round(home.y) };
	const all = marks(first, centre, AROUND);
	const inMiddle = ({ x, y }: Spot) =>
		Math.max(Math.abs(x), Math.abs(y)) <= MIDDLE;
	const middle = thinned(all.filter(inMiddle), MARKS / 4);
	const outer = thinned(
		all.filter(({ x, y }) => Math.max(Math.abs(x), Math.abs(y)) > BESIDE),
		MARKS,
	);
	if (middle.length < MIN_MIDDLE || outer.length < MIN_MARKS) return undefined;

	/**
	 * The part of these marks that is different there, if at most `most`.
	 * Marks under our own windows or off the picture say nothing.
	 */
	const off = (
		now: Glance,
		at: Spot,
		list: Mark[],
		most: number,
		hidden: Uint8Array | undefined,
	) => {
		const allowed = list.length * most;
		let seen = 0;
		let bad = 0;
		for (const one of list) {
			const x = at.x + one.x;
			const y = at.y + one.y;
			if (x < 0 || y < 0 || x >= width || y >= height) continue;
			const i = y * width + x;
			if (hidden?.[i]) continue;
			seen++;
			const shade = now.light[i]!;
			if (shade < one.low || shade > one.high) {
				if (++bad > allowed) return Infinity;
			}
		}
		return seen * 2 < list.length || bad > seen * most ? Infinity : bad / seen;
	};
	const probes = thinned([...middle, ...outer], PROBES);
	/** Cheap to ask of every place: too many of a few marks are different. */
	const ruledOut = (
		{ light }: Glance,
		x: number,
		y: number,
		hidden: Uint8Array | undefined,
	) => {
		let bad = 0;
		for (const one of probes) {
			const column = x + one.x;
			const row = y + one.y;
			if (column < 0 || row < 0 || column >= width || row >= height) continue;
			const i = row * width + column;
			if (hidden?.[i]) continue;
			const shade = light[i]!;
			if ((shade < one.low || shade > one.high) && ++bad > PROBES_OFF)
				return true;
		}
		return false;
	};
	const fits = (now: Glance, at: Spot, hidden: Uint8Array | undefined) => {
		const inside = off(now, at, middle, MIDDLE_OFF, hidden);
		if (inside === Infinity) return Infinity;
		return off(now, at, outer, OFF, hidden) + inside / 4;
	};

	/**
	 * Whether the first picture has the same surroundings in another place too,
	 * as with the rows of a list. A match far off could then be any of them.
	 */
	const elsewhere = () => {
		for (let dy = -FAR; dy < FAR; dy++)
			for (let dx = -FAR; dx < FAR; dx++) {
				if (Math.max(Math.abs(dx), Math.abs(dy)) <= MIDDLE) continue;
				const x = centre.x + dx;
				const y = centre.y + dy;
				if (x < 0 || y < 0 || x >= width || y >= height) continue;
				if (ruledOut(first, x, y, undefined)) continue;
				if (fits(first, { x, y }, undefined) !== Infinity) return true;
			}
		return false;
	};
	let repeats: boolean | undefined;

	return {
		/**
		 * Where the thing is with all that was around it. Nothing if that is
		 * nowhere, or in two places. `near` is looked at first, and it is the
		 * only place looked at when the surroundings repeat.
		 */
		find(sharper: Glance, near: Spot, hidden?: Uint8Array): Spot | undefined {
			const now = seen(sharper);
			let best: Spot | undefined;
			let lowest = Infinity;
			/** The best place that is not beside `best`. */
			let other = Infinity;
			const look = (x: number, y: number) => {
				if (ruledOut(now, x, y, hidden)) return;
				const cost = fits(now, { x, y }, hidden);
				if (cost === Infinity) return;
				const beside =
					best && Math.max(Math.abs(x - best.x), Math.abs(y - best.y)) <= 3;
				if (cost < lowest) {
					if (!beside) other = lowest;
					lowest = cost;
					best = { x, y };
				} else if (!beside) other = Math.min(other, cost);
			};
			const x = Math.round(near.x);
			const y = Math.round(near.y);
			for (let dy = -6; dy <= 6; dy++)
				for (let dx = -6; dx <= 6; dx++) look(x + dx, y + dy);
			if (!best && !(repeats ??= elsewhere()))
				for (
					let row = Math.max(0, y - FAR);
					row < Math.min(height, y + FAR);
					row++
				)
					for (
						let column = Math.max(0, x - FAR);
						column < Math.min(width, x + FAR);
						column++
					)
						look(column, row);
			return other <= lowest + 0.04 ? undefined : best;
		},
		/** Around its first place it is no longer the same: more than it moved. */
		changed(sharper: Glance, hidden?: Uint8Array): boolean {
			const now = seen(sharper);
			return off(now, centre, outer, OFF, hidden) === Infinity;
		},
		/** What is there was there in the first picture, and still is. */
		wasThere(sharper: Glance, at: Spot, hidden?: Uint8Array): boolean {
			const now = seen(sharper);
			const there = { x: Math.round(at.x), y: Math.round(at.y) };
			const same = (list: Mark[], picture: Glance) =>
				list.length >= MIN_MIDDLE &&
				off(picture, there, list, OFF * 2, hidden) !== Infinity;
			return (
				same(marks(first, there, MIDDLE), now) &&
				same(marks(now, there, MIDDLE), first)
			);
		},
	};
}
