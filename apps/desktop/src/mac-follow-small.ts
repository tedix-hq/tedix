import type { Glance } from "./mac-picture";

interface Point {
	x: number;
	y: number;
}

const HALF = 10;
const MAX_OFFSET = 7;
const GROUND_CHANGE = 5;
const SHOWS_GROUND = 8;
const LEAVES_GROUND = 6;
const MIN_POINTS = 12;
const REACH = 34;
const LOOK_FRAMES = 12;
const MAX_SPEED = 1;

interface Sample {
	x: number;
	y: number;
	shade: number;
}

type Found = Point & { alike: number };
type Seen = Found & { at: number };
type Match = { found: Found; earlier?: Seen };

/**
 * Learn a compact foreground from the points revealed as it leaves the pick.
 * Use that foreground only after seeing it move between two destinations.
 */
export function smallTarget(first: Glance, picked: Point) {
	const home = { x: Math.round(picked.x), y: Math.round(picked.y) };
	const { width, height } = first;
	const initial = first.light;
	const middle = home.y * width + home.x;
	const coreShade = initial[middle]!;
	// A compact target can have little contrast across the entire patch.
	let core = 0;
	let outline = 0;
	for (let dy = -9; dy <= 9; dy++) {
		for (let dx = -9; dx <= 9; dx++) {
			const change = Math.abs(initial[middle + dy * width + dx]! - coreShade);
			const radius = Math.max(Math.abs(dx), Math.abs(dy));
			if (radius <= 2 && change <= 5) core++;
			if (radius >= 8 && change >= 17) outline++;
		}
	}
	if (core < 22 || outline < 16) return undefined;
	let ground = initial;
	let last: Glance | undefined;
	let prior: Seen | undefined;
	let samples: Sample[] | undefined;
	let frames = 0;
	let waiting = false;
	const search = (
		image: Glance["light"],
		model: Sample[],
		centre: Point,
		reach: number,
		excluded: number,
		mismatchLimit: number,
	) => {
		let best: Found | undefined;
		let lowest = Infinity;
		const cx = Math.round(centre.x);
		const cy = Math.round(centre.y);
		for (
			let y = Math.max(HALF, cy - reach);
			y <= Math.min(height - 1 - HALF, cy + reach);
			y++
		) {
			for (
				let x = Math.max(HALF, cx - reach);
				x <= Math.min(width - 1 - HALF, cx + reach);
				x++
			) {
				if (
					excluded &&
					Math.max(Math.abs(x - home.x), Math.abs(y - home.y)) <= excluded
				)
					continue;
				const middle = y * width + x;
				if (Math.abs(image[middle]! - coreShade) > 10) continue;
				let shows = 0;
				let error = 0;
				let groundError = 0;
				let available = 0;
				for (const point of model) {
					const i = middle + point.y * width + point.x;
					const difference = Math.abs(image[i]! - point.shade);
					const againstGround = Math.abs(ground[i]! - point.shade);
					shows +=
						Math.abs(ground[i]! - image[i]!) >= SHOWS_GROUND &&
						difference + GROUND_CHANGE <= againstGround
							? 1
							: 0;
					if (againstGround >= SHOWS_GROUND) available++;
					error += difference;
					groundError += againstGround;
				}
				const alike = error / model.length;
				if (
					alike > mismatchLimit ||
					shows < Math.max(model.length * 0.26, available * 0.77) ||
					error * 3 > groundError
				)
					continue;
				// A coherent change outside the footprint means the reference
				// scene has shifted. A target match needs stable surroundings.
				let surroundings = 0;
				for (let d = -HALF; d <= HALF; d += 2) {
					for (const i of [
						middle - HALF * width + d,
						middle + HALF * width + d,
						middle + d * width - HALF,
						middle + d * width + HALF,
					]) {
						if (Math.abs(image[i]! - ground[i]!) >= SHOWS_GROUND)
							surroundings++;
					}
				}
				if (surroundings > 8) continue;
				const cost = alike + Math.hypot(x - centre.x, y - centre.y) * 0.17;
				if (cost < lowest) {
					lowest = cost;
					best = { x, y, alike };
				}
			}
		}
		return best;
	};
	return {
		get tentative() {
			return waiting;
		},
		get active() {
			return samples !== undefined;
		},
		next(
			now: Glance,
			time: number,
			expected: Point,
			other: number,
		): Match | undefined {
			const image = now.light;
			const mismatchLimit = Math.min(other, 4.5);
			if (samples) {
				const found = search(image, samples, expected, HALF, 0, mismatchLimit);
				return found && { found };
			}
			waiting = false;
			if (frames >= LOOK_FRAMES) {
				last = undefined;
				prior = undefined;
				return undefined;
			}
			frames++;
			const previous = last;
			last = now;

			const departure: Sample[] = [];
			const outside = [0, 0, 0, 0];
			let center = 0;
			let coreGone = 0;
			let strongChange = 0;
			for (let dy = -HALF; dy <= HALF; dy++) {
				for (let dx = -HALF; dx <= HALF; dx++) {
					const i = (home.y + dy) * width + home.x + dx;
					const shade = initial[i]!;
					const change = Math.abs(image[i]! - shade);
					if (change < LEAVES_GROUND) continue;
					if (change > 76 && Math.max(Math.abs(dx), Math.abs(dy)) <= MAX_OFFSET)
						strongChange++;
					if (
						Math.abs(dx) <= 2 &&
						Math.abs(dy) <= 2 &&
						Math.abs(shade - coreShade) <= 5
					)
						coreGone++;
					if (Math.max(Math.abs(dx), Math.abs(dy)) > MAX_OFFSET) {
						outside[
							Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 0 : 1) : dy > 0 ? 2 : 3
						]!++;
					} else if (
						!previous ||
						Math.abs(image[i]! - previous.light[i]!) <= GROUND_CHANGE
					) {
						departure.push({ x: dx, y: dy, shade });
						if (Math.abs(dx) <= 2 && Math.abs(dy) <= 2) center++;
					}
				}
			}
			// Part of the arriving target may still cross the border on one
			// side or at a corner. Changes on opposite sides suggest a scroll.
			const rest = Math.min(
				outside[0]! + outside[2]!,
				outside[0]! + outside[3]!,
				outside[1]! + outside[2]!,
				outside[1]! + outside[3]!,
			);
			// The large patch may still match the old background while the
			// core is gone. Withhold it while this local change is investigated.
			// A strong edge crossing the pick, such as a cursor, can cover
			// an ordinary target. Leave that to the ordinary patch match.
			if (strongChange >= 3) {
				prior = undefined;
				return undefined;
			}
			waiting = rest <= 10 && coreGone >= 5;
			if (
				rest > 3 ||
				center < 3 ||
				departure.length < MIN_POINTS ||
				departure.length > 170
			) {
				prior = undefined;
				return undefined;
			}
			// A strip of a label or a cursor crossing existing artwork can
			// change the centre too. Require the learned interior to agree.
			const model = departure.filter(
				(point) => Math.abs(point.shade - coreShade) <= 5,
			);
			if (model.length < Math.max(MIN_POINTS, departure.length * 0.48)) {
				prior = undefined;
				return undefined;
			}
			waiting = true;
			const radius =
				1 +
				Math.max(
					...model.map(({ x, y }) => Math.max(Math.abs(x), Math.abs(y))),
				);
			const found = search(
				image,
				model,
				prior ?? home,
				prior ? 16 : REACH,
				2 * radius,
				mismatchLimit,
			);
			const earlier = prior;
			prior = found && { ...found, at: time };
			if (!found || !earlier) return undefined;
			const elapsed = time - earlier.at;
			const move = Math.hypot(found.x - earlier.x, found.y - earlier.y);
			// Evidence at a second destination confirms a moving object.
			if (elapsed <= 0 || move < 2 || move > elapsed * MAX_SPEED)
				return undefined;
			// The first picture is valid ground once the area it originally
			// covered is filled from a picture where it has moved away.
			const reference = initial.slice();
			for (let y = home.y - radius; y <= home.y + radius; y++) {
				const start = y * width + home.x - radius;
				reference.set(image.subarray(start, start + 2 * radius + 1), start);
			}
			ground = reference;
			samples = model;
			last = undefined;
			prior = undefined;
			return { found, earlier };
		},
	};
}
