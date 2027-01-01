import type { Glance } from "./mac-picture";

/**
 * Where a list repeats a button, nothing at the button says which row it is in.
 * A row put in above moves them all on while the picture there stays the same.
 * What else is in its line, however far away, still tells. Something watched on
 * its way to another place is still the same one, and gets a new line there.
 */

interface Spot {
	x: number;
	y: number;
}

/** Half the height of a row's line, or half the width of a column's. */
const THICK = 10;
/** The line is compared in parts this long, so that a short word counts. */
const PART = 12;
/** A step in brightness that is the outline of something. */
const OUTLINE = 20;
/** Fewer outline points than this in a part say nothing. */
const MIN_POINTS = 4;
/** Outlines less alike than this are other things. Dimming does not count. */
const ALIKE = 0.6;
/** Closer than this along the line, it is the thing itself. */
const ITSELF = 6;

/**
 * Whether the thing at `home` has its look-alikes in a column or in a row, and
 * if so whether the other direction still shows what it showed. Nothing if it
 * looks like no other.
 */
export function lines(
	first: Glance,
	home: Spot,
	looksLike: (x: number, y: number) => boolean,
) {
	const { width, height } = first;
	const x = Math.round(home.x);
	const y = Math.round(home.y);
	const repeats = (across: boolean) => {
		const end = across ? width : height;
		for (let at = 0; at < end; at++) {
			if (Math.abs(at - (across ? x : y)) <= ITSELF) continue;
			for (let beside = -2; beside <= 2; beside++)
				if (across ? looksLike(at, y + beside) : looksLike(x + beside, at))
					return true;
		}
		return false;
	};
	// Look-alikes above or below are told apart by their rows, beside by columns.
	const rows = repeats(false);
	const columns = repeats(true);
	if (!rows && !columns) return undefined;

	/** The outlines of one part of a picture, by where they are. */
	const part = (
		picture: Glance,
		left: number,
		top: number,
		w: number,
		h: number,
		hidden: Uint8Array | undefined,
	) => {
		const points: number[] = [];
		const steps: number[] = [];
		let outlines = 0;
		for (let row = Math.max(0, top); row < Math.min(height, top + h); row++)
			for (
				let column = Math.max(0, left);
				column < Math.min(width - 1, left + w);
				column++
			) {
				const i = row * width + column;
				if (hidden?.[i] || hidden?.[i + 1]) continue;
				const step = picture.light[i + 1]! - picture.light[i]!;
				if (Math.abs(step) >= OUTLINE) outlines++;
				points.push(i);
				steps.push(step);
			}
		return outlines < MIN_POINTS ? undefined : { points, steps };
	};
	/** The line as it was, and where the thing was in it. */
	let from = home;
	let parts: NonNullable<ReturnType<typeof part>>[] = [];
	const read = (picture: Glance, spot: Spot, hidden?: Uint8Array) => {
		from = { ...spot };
		parts = [];
		const x = Math.round(spot.x);
		const y = Math.round(spot.y);
		const keep = (one: ReturnType<typeof part>) => one && parts.push(one);
		if (rows)
			for (let left = 0; left < width; left += PART)
				keep(part(picture, left, y - THICK, PART, THICK * 2 + 1, hidden));
		if (columns)
			for (let top = 0; top < height; top += PART)
				keep(part(picture, x - THICK, top, THICK * 2 + 1, PART, hidden));
	};
	read(first, home);

	/** How alike a part is at this move. Nothing if too little of it shows. */
	const alike = (
		now: Glance,
		{ points, steps }: (typeof parts)[number],
		dx: number,
		dy: number,
		hidden: Uint8Array | undefined,
	) => {
		let both = 0;
		let before = 0;
		let after = 0;
		let seen = 0;
		for (let n = 0; n < points.length; n++) {
			const from = points[n]!;
			const column = (from % width) + dx;
			const row = Math.floor(from / width) + dy;
			if (column < 0 || row < 0 || column >= width - 1 || row >= height)
				continue;
			const i = row * width + column;
			if (hidden?.[i] || hidden?.[i + 1]) continue;
			seen++;
			const step = now.light[i + 1]! - now.light[i]!;
			both += steps[n]! * step;
			before += steps[n]! ** 2;
			after += step ** 2;
		}
		if (seen * 2 < points.length || before < MIN_POINTS * OUTLINE ** 2)
			return undefined;
		return after ? both / Math.sqrt(before * after) : 0;
	};

	return {
		/** The thing is there in this picture: compare with its line from now on. */
		read,
		/**
		 * Something in its line is now something else, both where it was and
		 * where it would be had it moved along to `spot`.
		 */
		rewritten(now: Glance, spot: Spot, hidden?: Uint8Array): boolean {
			const dx = Math.round(spot.x - from.x);
			const dy = Math.round(spot.y - from.y);
			return parts.some((one) => {
				const still = alike(now, one, 0, 0, hidden);
				if (still === undefined || still >= ALIKE) return false;
				// A move is only exact to a point.
				for (let by = -1; by <= 1; by++)
					for (let bx = -1; bx <= 1; bx++) {
						const moved = alike(now, one, dx + bx, dy + by, hidden);
						if (moved === undefined || moved >= ALIKE) return false;
					}
				return true;
			});
		},
	};
}
