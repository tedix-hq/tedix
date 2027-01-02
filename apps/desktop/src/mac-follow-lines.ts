import type { Glance } from "./mac-picture";

/**
 * Where a list repeats a button, nothing at the button says which row it is in.
 * A row put in above moves them all on while the picture there stays the same.
 * What else is in its line, however far away, still tells. Something watched on
 * its way to another place is still the same one, and gets a new line there.
 *
 * Rows can differ in a few points only, too few to make a part of their line
 * unlike itself. Such a difference counts where the list evidently moved, so
 * that a pointer or a spinner in the line does not.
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
/** This near the target, marks are left to how the target itself looks. */
const BODY = 12;
/** What scaling and noise can add to a shade. */
const SLACK = 20;
/** This many points touching are a mark. Fewer are noise. */
const MARK = 4;

/**
 * Whether the thing at `home` has its look-alikes in a column or in a row, and
 * if so whether the other direction still shows what it showed. Nothing if it
 * looks like no other.
 */
export function lines(
	first: Glance,
	home: Spot,
	looksLike: (x: number, y: number) => boolean,
	detail?: Glance,
) {
	const { width: smallWidth, height: smallHeight } = first;
	const x = Math.round(home.x);
	const y = Math.round(home.y);
	const isRepeat = (across: boolean, at: number) => {
		if (Math.abs(at - (across ? x : y)) <= ITSELF) return false;
		for (let beside = -2; beside <= 2; beside++)
			if (across ? looksLike(at, y + beside) : looksLike(x + beside, at))
				return true;
		return false;
	};
	// Look-alikes above or below are told apart by their rows, beside by columns.
	const repeats = (across: boolean, end: number) => {
		for (let at = 0; at < end; at++) if (isRepeat(across, at)) return true;
		return false;
	};
	const rows = repeats(false, smallHeight);
	const columns = repeats(true, smallWidth);
	if (!rows && !columns) return undefined;
	const repeatSlots = new Map<number, boolean>();
	const { width, height } = detail ?? first;
	const scale = { x: width / smallWidth, y: height / smallHeight };
	const scaled = (spot: Spot) => ({ x: spot.x * scale.x, y: spot.y * scale.y });
	const half = detail ? THICK / 2 : THICK;
	const halfWidth = Math.round(half * scale.x);
	const halfHeight = Math.round(half * scale.y);
	const partWidth = Math.round(PART * scale.x);
	const partHeight = Math.round(PART * scale.y);

	/** One part of a picture: its points, and the outlines by where they are. */
	const part = (
		picture: Glance,
		left: number,
		top: number,
		w: number,
		h: number,
		hidden: Uint8Array | undefined,
		/** Part of a row's line, so that other lines are above and below. */
		row: boolean,
	) => {
		const points: number[] = [];
		const steps: number[] = [];
		let outlines = 0;
		for (let y = Math.max(0, top); y < Math.min(height, top + h); y++)
			for (let x = Math.max(0, left); x < Math.min(width - 1, left + w); x++) {
				const i = y * width + x;
				if (hidden?.[i] || hidden?.[i + 1]) continue;
				const step = picture.light[i + 1]! - picture.light[i]!;
				if (Math.abs(step) >= OUTLINE) outlines++;
				if (!detail) {
					points.push(i);
					steps.push(step);
				}
			}
		// A mark cut in two by the end of a part still counts as one.
		const marks: number[] = [];
		const right = Math.min(width, left + w + (row ? MARK - 1 : 0));
		const bottom = Math.min(height, top + h + (row ? 0 : MARK - 1));
		for (let y = Math.max(0, top); y < bottom; y++)
			for (let x = Math.max(0, left); x < right; x++)
				if (!hidden?.[y * width + x]) marks.push(y * width + x);
		return { points, steps, marks, row, outlined: outlines >= MIN_POINTS };
	};
	/** The line as it was, and where the thing was in it. */
	let from = home;
	let then = first;
	let parts: ReturnType<typeof part>[] = [];
	/** The last answer: it is asked for far more often than pictures come. */
	let answered:
		| { now: Glance; key: string; hidden?: Uint8Array; moved: boolean }
		| undefined;
	const read = (picture: Glance, spot: Spot, hidden?: Uint8Array) => {
		from = scaled(spot);
		then = picture;
		parts = [];
		answered = undefined;
		const x = Math.round(from.x);
		const y = Math.round(from.y);
		if (rows)
			for (let left = 0; left < width; left += partWidth)
				parts.push(
					part(
						picture,
						left,
						y - halfHeight,
						partWidth,
						halfHeight * 2 + 1,
						hidden,
						true,
					),
				);
		if (columns)
			for (let top = 0; top < height; top += partHeight)
				parts.push(
					part(
						picture,
						x - halfWidth,
						top,
						halfWidth * 2 + 1,
						partHeight,
						hidden,
						false,
					),
				);
	};
	read(detail ?? first, home);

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

	/**
	 * Whether a mark differs between these points of the line as it was, moved
	 * by `was`, and the picture moved by `at`. A dimmed screen is no mark.
	 */
	const marked = (
		now: Glance,
		{ marks, row }: (typeof parts)[number],
		was: Spot,
		at: Spot,
		hidden: Uint8Array | undefined,
	) => {
		/** The point in the old and in the new picture, if both show it. */
		const pair = (point: number) => {
			const x = point % width;
			const y = Math.floor(point / width);
			if (
				Math.abs(row ? x - from.x : y - from.y) <=
				BODY * (row ? scale.x : scale.y)
			)
				return undefined;
			const oldX = x + was.x;
			const oldY = y + was.y;
			const newX = x + at.x;
			const newY = y + at.y;
			if (oldX < 0 || oldY < 0 || oldX >= width || oldY >= height)
				return undefined;
			if (newX < 0 || newY < 0 || newX >= width || newY >= height)
				return undefined;
			const after = newY * width + newX;
			return hidden?.[after]
				? undefined
				: { before: oldY * width + oldX, after };
		};
		const differs = (gain: number) => {
			const off = new Set<number>();
			let changed = 0;
			for (const point of marks) {
				const both = pair(point);
				if (!both) continue;
				const { before, after } = both;
				const shade = then.light[before]!;
				const seen = now.light[after]!;
				if (Math.abs(seen - shade * gain) <= SLACK) continue;
				// A glyph can change in several separated places. At native
				// resolution the matching row supplies the corroboration.
				if (detail) {
					if (++changed >= MARK) return true;
					continue;
				}
				let low = shade;
				let high = shade;
				// A move by part of a point gives a shade halfway to the next.
				for (const beside of [-1, 1, -width, width]) {
					const halfway = (shade + (then.light[before + beside] ?? shade)) / 2;
					low = Math.min(low, halfway);
					high = Math.max(high, halfway);
				}
				if (seen >= low * gain - SLACK && seen <= high * gain + SLACK) continue;
				off.add(point);
				const mark = [point];
				const taken = new Set(mark);
				for (const one of mark)
					for (const beside of [-1, 1, -width, width])
						if (off.has(one + beside) && !taken.has(one + beside)) {
							taken.add(one + beside);
							mark.push(one + beside);
						}
				if (mark.length >= MARK) return true;
			}
			return false;
		};
		if (!differs(1)) return false;
		const gains: number[] = [];
		for (const point of marks) {
			const both = pair(point);
			if (both)
				gains.push(now.light[both.after]! / (then.light[both.before]! || 1));
		}
		gains.sort((a, b) => a - b);
		return differs(gains[gains.length >> 1]!);
	};
	/**
	 * Marks in the line are others now, and it is the list that moved: what is
	 * here was in another line before, or the whole old line is now elsewhere.
	 */
	const moved = (
		now: Glance,
		dx: number,
		dy: number,
		hidden: Uint8Array | undefined,
	) => {
		const stay = { x: 0, y: 0 };
		// A small-picture match can drift by a pixel while the row itself is
		// stationary. Compare the exact native pixels in that slot.
		const stationary =
			detail && Math.abs(dx) <= scale.x && Math.abs(dy) <= scale.y;
		const candidate = detail && !stationary ? { x: dx, y: dy } : stay;
		const alignX = detail ? Math.ceil(scale.x / 2) : 1;
		const alignY = detail ? Math.ceil(scale.y / 2) : 1;
		const changed = parts.filter((one) => {
			if (!detail && !marked(now, one, stay, stay, hidden)) return false;
			if (stationary) return marked(now, one, stay, stay, hidden);
			// A move is only exact to a point.
			for (let by = -alignY; by <= alignY; by++)
				for (let bx = -alignX; bx <= alignX; bx++)
					if (!marked(now, one, stay, { x: dx + bx, y: dy + by }, hidden))
						return false;
			return true;
		});
		return [true, false].some((row) => {
			const here = changed.filter((one) => one.row === row);
			if (!here.length) return false;
			const line = parts.filter((one) => one.row === row && one.outlined);
			const end = row ? height : width;
			const ratio = row ? scale.y : scale.x;
			for (let at = 0; at < end; at++) {
				const by = at - Math.round(row ? from.y : from.x);
				if (Math.abs(by) <= ITSELF * ratio) continue;
				const other = row ? { x: 0, y: by } : { x: by, y: 0 };
				if (detail) {
					const slot = Math.round((row ? y : x) + by / ratio);
					const key = row ? slot : -slot - 1;
					if (!repeatSlots.has(key)) repeatSlots.set(key, isRepeat(!row, slot));
					if (!repeatSlots.get(key)) continue;
				}
				if (here.some((one) => !marked(now, one, other, candidate, hidden)))
					return true;
				if (
					(!detail ||
						here.some(
							(one) =>
								one.outlined && marked(then, one, stay, other, undefined),
						)) &&
					line.every((one) => !marked(now, one, stay, other, hidden))
				)
					return true;
			}
			return false;
		});
	};

	return {
		/** The thing is there in this picture: compare with its line from now on. */
		read,
		/**
		 * Something in its line is now something else, both where it was and
		 * where it would be had it moved along to `spot`.
		 */
		rewritten(now: Glance, spot: Spot, hidden?: Uint8Array): boolean {
			spot = scaled(spot);
			const dx = Math.round(spot.x - from.x);
			const dy = Math.round(spot.y - from.y);
			const unlike =
				!detail &&
				parts.some((one) => {
					if (!one.outlined) return false;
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
			if (unlike) return true;
			const key = `${dx},${dy}`;
			if (
				answered?.now !== now ||
				answered.key !== key ||
				answered.hidden !== hidden
			)
				answered = { now, key, hidden, moved: moved(now, dx, dy, hidden) };
			return answered.moved;
		},
	};
}
