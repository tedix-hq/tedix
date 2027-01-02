import { surroundings } from "./mac-follow-around";
import { lines } from "./mac-follow-lines";
import { smallTarget } from "./mac-follow-small";
import { type Course, courseTo, type Glance, type Place } from "./mac-picture";
import type { Area } from "./mac-show";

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
/** Less unlike than this, outside our own windows, is the very same picture. */
const SAME = 3;
/** How much of a change in shade of the whole piece counts. */
const SHADE = 0.1;
/** Larger changes in shade must still contribute to the mismatch. */
const MAX_SHADE_SHIFT = 48;
/** Further than this from its path, and it has changed its course. */
const JOLT = 6;
/** Pictures in which something may pass in front of it. */
const COVERED_PICTURES = 2;
/** Pictures of it going one way before it is known by where it went. */
const WATCHED_PICTURES = 3;
/** Speed and its change settle over about this long. */
const SPEED_MS = 60;
const PUSH_MS = 55;
/** Avoid inferring a large initial speed from a small timestamp difference. */
const FIRST_SPEED_MS = 16;
/** A path is fitted to where it was during this long. */
const PATH_MS = 300;
/** Fewer places than this say nothing about a bend. */
const PATH_PLACES = 6;
/** Further than this from the places, in points, and the path is not theirs. */
const PATH_OFF = 1.5;
/** Circling or swinging has to leave at most this part of what a bend misses. */
const TURN_BETTER = 0.85;
/** What was said this long ago is compared with where it is now. */
const JUDGE_MS = 90;
/** How much the newest comparison counts. */
const JUDGE_SHARE = 0.3;
/** Turns and swings a second that are looked for. */
const TURNS = Array.from(
	{ length: 20 },
	(_, i) => (0.3 * 1.12 ** i * 2 * Math.PI) / 1000,
);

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
 * getting lighter or darker counts little: screens dim and fade. `hidden`
 * points show nothing of the screen and are left out.
 */
function difference(
	picture: Glance,
	left: number,
	top: number,
	wanted: Float32Array,
	every: number,
	hidden: Uint8Array | undefined,
): number {
	const { width, height, light } = picture;
	const side = HALF * 2 + 1;
	if (left < 0 || top < 0 || left + side > width || top + side > height)
		return Infinity;
	let shade = 0;
	let weight = 0;
	// The range of what is left to compare, when a part is hidden.
	let covers = false;
	let darkest = Infinity;
	let lightest = -Infinity;
	for (let row = 0; row < side; row += every)
		for (let column = 0; column < side; column += every) {
			const i = row * side + column;
			const at = (top + row) * width + left + column;
			if (hidden?.[at]) {
				covers = true;
				continue;
			}
			darkest = Math.min(darkest, wanted[i]!);
			lightest = Math.max(lightest, wanted[i]!);
			shade += WEIGHTS[i]! * (light[at]! - wanted[i]!);
			weight += WEIGHTS[i]!;
		}
	// Bare ground beside the hidden part would fit wherever the thing went.
	if (covers && !(lightest - darkest >= PLAIN)) return Infinity;
	shade = Math.max(-MAX_SHADE_SHIFT, Math.min(MAX_SHADE_SHIFT, shade / weight));
	let sum = 0;
	for (let row = 0; row < side; row += every)
		for (let column = 0; column < side; column += every) {
			const i = row * side + column;
			const at = (top + row) * width + left + column;
			if (hidden?.[at]) continue;
			sum += WEIGHTS[i]! * Math.abs(light[at]! - wanted[i]! - shade);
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

interface Seen extends Spot {
	at: number;
}

/**
 * The path through the last places in one direction, as seen from the newest:
 * straight, a steady bend, or a circle or swing at `turn`. Something that
 * circles or swings changes its speed against its own direction, in step. A
 * steady bend alone falls behind such a path within 100 ms.
 */
function path(seen: Seen[], of: (one: Seen) => number, turn: number) {
	const newest = seen.at(-1)!.at;
	// Three parts: where it is, its speed, and how the speed changes.
	const parts = seen.map(({ at }) => {
		const ms = at - newest;
		return turn
			? [1, Math.sin(turn * ms) / turn, (1 - Math.cos(turn * ms)) / turn ** 2]
			: [1, ms, (ms * ms) / 2];
	});
	const rows = [0, 1, 2].map((i) => [
		...[0, 1, 2].map((j) =>
			parts.reduce((sum, part) => sum + part[i]! * part[j]!, 0),
		),
		seen.reduce((sum, one, n) => sum + parts[n]![i]! * of(one), 0),
	]);
	for (let i = 0; i < 3; i++) {
		let pivot = i;
		for (let r = i + 1; r < 3; r++)
			if (Math.abs(rows[r]![i]!) > Math.abs(rows[pivot]![i]!)) pivot = r;
		[rows[i], rows[pivot]] = [rows[pivot]!, rows[i]!];
		if (Math.abs(rows[i]![i]!) < 1e-12) return undefined;
		for (let r = 0; r < 3; r++) {
			if (r === i) continue;
			const by = rows[r]![i]! / rows[i]![i]!;
			for (let c = i; c < 4; c++) rows[r]![c]! -= by * rows[i]![c]!;
		}
	}
	const [place, speed, push] = rows.map((row, i) => row[3]! / row[i]!);
	let off = 0;
	seen.forEach((one, n) => {
		const [a, b, c] = parts[n]!;
		off += (place! * a! + speed! * b! + push! * c! - of(one)) ** 2;
	});
	return {
		place: place!,
		speed: speed!,
		push: push!,
		turn,
		off: Math.sqrt(off / seen.length),
	};
}

/** The best path through the newest places that fit one. */
function course(seen: Seen[]): Course | undefined {
	for (let from = 0; seen.length - from >= PATH_PLACES; from += 2) {
		const places = seen.slice(from);
		const fit = (turn: number) => {
			const x = path(places, (place) => place.x, turn);
			const y = path(places, (place) => place.y, turn);
			return x && y && { x, y, off: Math.hypot(x.off, y.off) };
		};
		const plain = fit(0);
		if (!plain) return undefined;
		// One turn for both directions is a circle. Each its own is a figure of
		// eight, and has to fit that much better again.
		let round = plain;
		let apart = plain;
		for (const turn of TURNS) {
			const one = fit(turn);
			if (!one) continue;
			if (one.off < round.off) round = one;
			const x = one.x.off < apart.x.off ? one.x : apart.x;
			const y = one.y.off < apart.y.off ? one.y : apart.y;
			apart = { x, y, off: Math.hypot(x.off, y.off) };
		}
		let best = round.off > plain.off * TURN_BETTER ? plain : round;
		if (apart.off < best.off * TURN_BETTER) best = apart;
		if (best.off <= PATH_OFF)
			return {
				x: best.x.place,
				y: best.y.place,
				speed: { x: best.x.speed, y: best.y.speed },
				push: { x: best.x.push, y: best.y.push },
				turn: { x: best.x.turn, y: best.y.turn },
			};
	}
	return undefined;
}

export interface Follow {
	/** The next picture and when it was taken, in milliseconds. */
	next(picture: Glance, at: number): void;
	/** Where it is `ahead` milliseconds after the last picture, if known. */
	place(ahead?: number): Place | undefined;
	/** Where it is at the last picture and how it moves on, if known. */
	course(): Course | undefined;
	/**
	 * It may be another one that looks the same: its line now says something
	 * else. No place is given then, and nothing should be clicked there.
	 */
	doubtful(): boolean;
	/** Our own windows are in these areas of later pictures from now on. */
	cover(ours: Area[]): void;
}

/** The points of a picture that these areas cover, in thousandths. */
function covering(areas: Area[], width: number, height: number) {
	if (!areas.length) return undefined;
	const hidden = new Uint8Array(width * height);
	for (const area of areas) {
		// Scaling the picture down spreads their edges by a point.
		const left = Math.max(0, Math.floor((area.x * width) / 1000) - 1);
		const right = Math.min(
			width,
			Math.ceil(((area.x + area.width) * width) / 1000) + 1,
		);
		const top = Math.max(0, Math.floor((area.y * height) / 1000) - 1);
		const bottom = Math.min(
			height,
			Math.ceil(((area.y + area.height) * height) / 1000) + 1,
		);
		for (let y = top; y < bottom; y++)
			if (left < right) hidden.fill(1, y * width + left, y * width + right);
	}
	return hidden;
}

/**
 * Follows what is at `place` in `picture`. Nothing if it is a plain area.
 * `ours` are the areas where later pictures show our own windows, such as the
 * ring around the target. Taken for the screen, the ring makes the button
 * beside it look more like the target than the target does.
 */
export function follow(
	picture: Glance,
	place: Place,
	at: number,
	ours: Area[] = [],
	identity?: { planned: Glance; current: () => Glance | undefined },
): Follow | undefined {
	const { width, height } = picture;
	let masked = covering(ours, width, height);
	/** The first picture shows through where ours would be in the way. */
	const uncovered = (now: Glance): Glance => {
		const hidden = masked;
		return hidden
			? {
					width,
					height,
					light: now.light.map((shade, i) =>
						hidden[i] ? picture.light[i]! : shade,
					),
				}
			: now;
	};
	let spot: Spot = {
		x: (place.x * width) / 1000,
		y: (place.y * height) / 1000,
	};
	const home = spot;
	const corner = {
		x: Math.round(home.x) - HALF,
		y: Math.round(home.y) - HALF,
	};
	const first = piece(picture, spot);
	if (!first) return undefined;
	const detail = contrast(first);
	const small = smallTarget(picture, spot);
	const plain = detail < PLAIN;
	if (plain && !small) return undefined;
	/** More than this, and it is something else. */
	const other = Math.max(10, detail * 0.55);
	let latest = first;
	const around = surroundings(picture, home);
	const looksLike = (x: number, y: number) =>
		difference(picture, x - HALF, y - HALF, first, 2, undefined) <= other;
	const line = lines(picture, home, looksLike);
	const planned =
		identity && identity.planned.width > width ? identity.planned : undefined;
	const fineLine = planned && lines(picture, home, looksLike, planned);
	const fineCover = (areas: Area[]) =>
		planned && fineLine && covering(areas, planned.width, planned.height);
	let fineMask = fineCover(ours);
	let latestPicture = picture;
	/** Where it set out on the way it is going now, and for how many pictures. */
	let way = { ...spot, pictures: 0 };
	const doubtful = () => {
		const now = fineLine && identity?.current();
		// Without a native sample, sustained motion is stronger evidence than
		// the coarse line. Keep the original native line to check look-alikes.
		if (!planned || !fineLine || !now)
			return (
				!small?.active &&
				!way.pictures &&
				!!line?.rewritten(latestPicture, spot, masked)
			);
		return (
			now.width !== planned.width ||
			now.height !== planned.height ||
			fineLine.rewritten(now, spot, fineMask)
		);
	};
	/** It was seen to go somewhere without its surroundings. */
	let onItsOwn = false;
	/** How far the middle of it is from the middle of `latest`. */
	let slip: Spot = { x: 0, y: 0 };
	let speed: Spot = { x: 0, y: 0 };
	/** How its speed changes: it falls, turns or brakes. */
	let push: Spot = { x: 0, y: 0 };
	let before = at;
	const overlaps = ({ x, y }: Spot) => {
		if (!masked) return false;
		for (let row = y - HALF; row <= y + HALF; row++)
			for (let column = x - HALF; column <= x + HALF; column++)
				if (masked[row * width + column]) return true;
		return false;
	};
	let missing = 0;
	/** A second long step in a row is a way of moving, not another jump. */
	let justLeapt = false;
	let covered = 0;
	/** Where it was lately, while it kept to one path. */
	let seen: Seen[] = [{ ...spot, at }];
	/** The path through those places, if they fit one. */
	let fitted: Course | undefined;
	/**
	 * What each way of going on said earlier, and how far off that was by
	 * now. The path through its places is only used while it says it better.
	 */
	let said: { at: number; fitted?: Course; plain: Course }[] = [];
	const missed = { fitted: 0, plain: 0 };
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
			latestPicture = now;
			// Pictures were missed, or nothing moved. Both are looked for.
			const gap = passed > STILL_MS;
			const curve = gap ? 0 : (passed * passed) / 2;
			const onward = {
				x: spot.x + speed.x * passed + push.x * curve,
				y: spot.y + speed.y * passed + push.y * curve,
			};
			const near = (wanted: Float32Array, x: number, y: number, every = 1) =>
				difference(now, x - HALF, y - HALF, wanted, every, masked);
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
			const compact = small?.next(uncovered(now), time, onward, other);
			if (compact?.earlier) {
				// Start the motion estimate with the two confirmed places.
				const elapsed = time - compact.earlier.at;
				spot = compact.earlier;
				seen = [{ ...spot, at: compact.earlier.at }];
				said = [];
				speed = {
					x: (compact.found.x - spot.x) / elapsed,
					y: (compact.found.y - spot.y) / elapsed,
				};
				push = { x: 0, y: 0 };
			}
			// What is around it says which of several look-alikes it is.
			const tell = onItsOwn || small?.active ? undefined : around;
			// While all around it is as it was, it can only have moved by itself.
			const shifted = !!tell?.changed(now, masked);
			const whole = shifted ? tell!.find(now, onward, masked) : undefined;
			let best = small?.active
				? compact?.found
				: whole
					? { ...whole, alike: 0 }
					: look(gap ? spot : onward);
			if (best && !whole && !small?.active && gap && (speed.x || speed.y)) {
				const moved = look(onward);
				if (moved.alike < best.alike) best = moved;
			}
			/**
			 * Too far to have moved there from where it stood: it is just there
			 * now. One such step says nothing about where it goes next.
			 */
			const leapt: boolean =
				!!best &&
				!justLeapt &&
				(!!whole || (!compact && Math.hypot(speed.x, speed.y) * passed < 1)) &&
				Math.hypot(best.x - spot.x, best.y - spot.y) > REACH / 4;
			// Under our ring little of it shows, and a button beside it can
			// look nearly the same. Where all that shows is as it was, it stands
			// still, unless the very same is somewhere else.
			const unchanged = (x: number, y: number) =>
				difference(now, x, y, first, 1, masked) < SAME;
			if (
				(!shifted ||
					(whole && Math.hypot(whole.x - home.x, whole.y - home.y) <= 1)) &&
				overlaps({ x: corner.x + HALF, y: corner.y + HALF }) &&
				unchanged(corner.x, corner.y) &&
				!(
					best &&
					Math.hypot(best.x - home.x, best.y - home.y) > JOLT &&
					unchanged(Math.round(best.x) - HALF, Math.round(best.y) - HALF)
				)
			) {
				missing = covered = 0;
				spot = home;
				speed = { x: 0, y: 0 };
				push = { x: 0, y: 0 };
				slip = { x: 0, y: 0 };
				latest = first;
				seen = [{ ...home, at: time }];
				said = [];
				fitted = undefined;
				return;
			}
			if (tell && !whole && best && best.alike <= other) {
				const away = Math.hypot(best.x - home.x, best.y - home.y) > JOLT;
				// All around it went elsewhere, or the one found was there all
				// along: that is not it.
				if (shifted || (away && tell.wasThere(now, best, masked))) {
					missing++;
					speed = { x: 0, y: 0 };
					push = { x: 0, y: 0 };
					return;
				}
				onItsOwn = away;
			}
			if (!best || best.alike > other) {
				missing++;
				push = { x: 0, y: 0 };
				if (!gap) spot = onward;
				return;
			}
			missing = 0;
			justLeapt = leapt;
			let found: Spot = best;
			if (!small?.active) {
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
				found = fine(first, same);
				if (same.cost > other / 2) {
					found = fine(latest, best);
					found = { x: found.x + slip.x, y: found.y + slip.y };
				}
			}
			const off = compact?.earlier
				? { x: 0, y: 0 }
				: { x: found.x - onward.x, y: found.y - onward.y };
			const jolt = Math.hypot(off.x, off.y) > JOLT;
			// Off its path and not quite like it: something is in front of it,
			// for a moment.
			covered = jolt && !gap && best.alike > other / 3 ? covered + 1 : 0;
			const hidden = covered > 0 && covered <= COVERED_PICTURES;
			if (!hidden && (gap || jolt || leapt)) {
				seen = [];
				said = [];
			}
			if (!hidden) seen.push({ ...found, at: time });
			while (seen[0] && time - seen[0].at > PATH_MS) seen.shift();
			const earlier = said.findLast((one) => time - one.at >= JUDGE_MS);
			if (earlier && !hidden) {
				said = said.filter((one) => one.at > earlier.at);
				const wrong = (course: Course) => {
					const there = courseTo(course, time - earlier.at);
					return Math.hypot(there.x - found.x, there.y - found.y);
				};
				missed.plain += (wrong(earlier.plain) - missed.plain) * JUDGE_SHARE;
				if (earlier.fitted)
					missed.fitted +=
						(wrong(earlier.fitted) - missed.fitted) * JUDGE_SHARE;
			}
			if (hidden) push = { x: 0, y: 0 };
			else if (leapt) {
				speed = { x: 0, y: 0 };
				push = { x: 0, y: 0 };
			} else if (gap || jolt || firstStep) {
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
			// Watched going there, picture by picture: it is still the same one.
			const step = Math.hypot(found.x - spot.x, found.y - spot.y);
			if (step < 1 || jolt || leapt || gap) way = { ...found, pictures: 0 };
			else if (
				++way.pictures >= WATCHED_PICTURES &&
				Math.hypot(found.x - way.x, found.y - way.y) > JOLT
			)
				line?.read(now, found, masked);
			spot = found;
			fitted = hidden ? undefined : course(seen);
			said.push({ at: time, fitted, plain: { ...spot, speed, push } });
			const cut = { x: Math.round(spot.x), y: Math.round(spot.y) };
			// What is partly hidden would be a poor thing to look for next.
			const taken =
				small?.active || overlaps(cut) ? undefined : piece(now, cut);
			if (taken) {
				latest = taken;
				slip = { x: spot.x - cut.x, y: spot.y - cut.y };
			}
		},
		course() {
			if (
				missing ||
				(!small?.active && (plain || small?.tentative)) ||
				doubtful()
			)
				return undefined;
			const here =
				fitted && seen.at(-1)?.at === before && missed.fitted <= missed.plain
					? // Where it was seen, not where the path puts it.
						{ ...fitted, ...spot }
					: { ...spot, speed, push };
			if (here.x < 0 || here.y < 0 || here.x > width || here.y > height)
				return undefined;
			const scaled = ({ x, y }: Spot) => ({
				x: (x * 1000) / width,
				y: (y * 1000) / height,
			});
			return {
				...scaled(here),
				speed: scaled(here.speed),
				push: here.push && scaled(here.push),
				turn: here.turn,
			};
		},
		doubtful,
		cover(ours) {
			masked = covering(ours, width, height);
			fineMask = fineCover(ours);
		},
		place(ahead = 0) {
			const here = this.course();
			if (!here) return undefined;
			const { x, y } = courseTo(here, ahead);
			return x < 0 || y < 0 || x > 1000 || y > 1000 ? undefined : { x, y };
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
