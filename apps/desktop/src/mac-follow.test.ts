import { expect, test } from "bun:test";
import { follow, followedPosition } from "./mac-follow";
import { headingTo, macGuard, type Glance } from "./mac-picture";

/** Cups that look the same, on a striped table. */
function table(
	cups: { x: number; y: number; shade?: number }[],
	wall?: number,
): Glance {
	const width = 480;
	const height = 270;
	const light = new Uint8Array(width * height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			let shade = 60 + ((x >> 4) % 2) * 12 + (y % 9);
			for (const cup of cups) {
				const dx = Math.abs(x - cup.x);
				const dy = y - cup.y;
				if (dy > -16 && dy < 16 && dx < 10 + dy / 4)
					shade = (dy < -10 ? 240 : 150 + dx * 4) + (cup.shade ?? 0);
			}
			if (wall !== undefined && Math.abs(x - wall) < 14) shade = 20;
			light[y * width + x] = shade;
		}
	return { width, height, light };
}
const place = (x: number, y: number) => ({
	x: (x * 1000) / 480,
	y: (y * 1000) / 270,
});

test("follows one cup while it changes places with another", () => {
	// Half a circle in a second, at 30 pictures a second.
	const at = (ms: number) => {
		const turn = (Math.min(ms, 1000) / 1000) * Math.PI;
		const x = Math.cos(turn) * 60;
		const y = Math.sin(turn) * 34;
		return {
			ours: { x: 200 - x, y: 140 - y },
			other: { x: 200 + x, y: 140 + y },
		};
	};
	const picture = (ms: number) =>
		table([at(ms).ours, at(ms).other, { x: 380, y: 140 }]);
	const cup = follow(picture(0), place(140, 140), 0)!;
	for (let ms = 33; ms <= 1300; ms += 33) {
		cup.next(picture(ms), ms);
		// Where it will be when the click arrives.
		const ahead = at(ms + 100).ours;
		const found = cup.place(100)!;
		const off = Math.hypot(
			(found.x * 480) / 1000 - ahead.x,
			(found.y * 270) / 1000 - ahead.y,
		);
		// Nobody can know that it stops at 1000.
		if (ms > 200 && ms < 900) expect(off).toBeLessThan(9);
	}
	expect(cup.place()!.x).toBeCloseTo(place(260, 140).x, -1);
});

test("says nothing while it is hidden, gone or never was there", () => {
	const scene = (x: number, wall?: number) => table([{ x, y: 140 }], wall);
	const cup = follow(scene(100), place(100, 140), 0)!;
	const seen: (number | undefined)[] = [];
	for (let i = 1; i <= 20; i++) {
		cup.next(scene(100 + i * 6, 160), i * 33);
		const found = cup.place();
		seen.push(found && Math.round((found.x * 480) / 1000));
	}
	expect(seen[1]).toBe(112);
	expect(seen).toContain(undefined);
	expect(seen.at(-1)).toBe(220);
	for (let i = 21; i < 60; i++) cup.next(table([]), i * 33);
	expect(cup.place()).toBeUndefined();
	expect(follow(table([]), place(300, 60), 0)).toBeUndefined();
});

test("a sudden jump and then a still screen do not send it away", () => {
	const scene = (y: number) => table([{ x: 200, y }]);
	const cup = follow(scene(100), place(200, 100), 0)!;
	cup.next(scene(125), 16);
	for (const at of [520, 1020, 1520]) cup.next(scene(125), at);
	// Now to a part of a point, so not exactly the same number.
	const found = cup.place(100)!;
	expect(found.x).toBeCloseTo(place(200, 125).x, 0);
	expect(found.y).toBeCloseTo(place(200, 125).y, 0);
});

test("keeps following through missed pictures and a dimmed screen", () => {
	// A busy Mac misses pictures for 200 ms while it moves, then the screen dims.
	const scene = (ms: number) => {
		const picture = table([{ x: 60 + ms * 0.22, y: 140 }]);
		if (ms > 1000) picture.light = picture.light.map((shade) => shade * 0.7);
		return picture;
	};
	const cup = follow(scene(0), place(60, 140), 0)!;
	for (let ms = 33; ms <= 1400; ms += 33) {
		if (ms > 500 && ms < 700) continue;
		cup.next(scene(ms), ms);
		if (ms < 200) continue;
		const found = cup.place(100)!;
		expect(
			Math.abs((found.x * 480) / 1000 - (60 + (ms + 100) * 0.22)),
		).toBeLessThan(3);
	}
});

const steady = (ms: number) => [{ x: 80 + ms * 0.17, y: 135 + ms * 0.035 }];
const speedingUp = (ms: number) => [
	{ x: 80 + ms * (0.04 + ms * 0.00016), y: 140 },
];
const scenarios = [
	{ name: "steady", targets: steady, maxMeanError: 1.9 },
	{ name: "speeding up", targets: speedingUp, maxMeanError: 2 },
	{
		name: "turning",
		maxMeanError: 4,
		targets: (ms: number) => [
			{ x: 220 + 55 * Math.cos(ms / 230), y: 135 + 55 * Math.sin(ms / 230) },
		],
	},
	{
		name: "bouncing",
		// The forecast cannot know about the reversal before it sees it.
		maxMeanError: 6,
		targets: (ms: number) => [
			{ x: 100 + 0.26 * (550 - Math.abs(ms - 550)), y: 140 },
		],
	},
	{
		name: "look-alikes",
		maxMeanError: 1.9,
		targets: (ms: number) => {
			const angle = (ms * Math.PI) / 1000;
			return [
				{ x: 220 - 65 * Math.cos(angle), y: 135 - 25 * Math.sin(angle) },
				{ x: 220 + 65 * Math.cos(angle), y: 135 + 25 * Math.sin(angle) },
			];
		},
	},
	{
		name: "brightness change",
		maxMeanError: 2,
		targets: (ms: number) => [
			{ ...speedingUp(ms)[0]!, shade: ms >= 460 && ms < 760 ? -44 : 0 },
		],
	},
	{
		name: "uneven frame times",
		targets: speedingUp,
		intervals: [17, 53, 24, 46, 32],
		maxMeanError: 2,
	},
	// Straight on from its speed misses these by 4 to 17 points.
	{
		name: "a circle a second",
		ms: 1500,
		maxMeanError: 4,
		targets: (ms: number) => [
			{
				x: 240 + 45 * Math.cos((ms * Math.PI) / 500),
				y: 135 + 45 * Math.sin((ms * Math.PI) / 500),
			},
		],
	},
	{
		name: "a swing 1.2 times a second",
		ms: 1500,
		maxMeanError: 4,
		targets: (ms: number) => [
			{ x: 240 + 70 * Math.sin((ms * Math.PI * 2.4) / 1000), y: 135 },
		],
	},
	{
		name: "a figure of eight",
		ms: 2000,
		maxMeanError: 4,
		targets: (ms: number) => [
			{
				x: 240 + 80 * Math.sin((ms * Math.PI * 1.2) / 1000),
				y: 135 + 45 * Math.sin((ms * Math.PI * 2.4) / 1000),
			},
		],
	},
	{
		name: "a throw",
		ms: 1100,
		maxMeanError: 2,
		targets: (ms: number) => [
			{ x: 60 + ms * 0.3, y: 200 - ms * 0.5 + ms * ms * 0.00042 },
		],
	},
];

for (const {
	name,
	targets,
	maxMeanError,
	intervals = [33],
	ms = 1000,
} of scenarios) {
	test(`predicts synthetic motion: ${name}`, () => {
		const initial = targets(0)[0]!;
		const tracker = follow(table(targets(0)), place(initial.x, initial.y), 0)!;
		const errors: number[] = [];
		let missed = 0;
		let time = 0;
		for (let frame = 0; ; frame++) {
			time += intervals[frame % intervals.length]!;
			if (time > ms) break;
			tracker.next(table(targets(time)), time);
			// The fit of a circle or swing needs a few pictures.
			if (time < (ms > 1000 ? 250 : 100)) continue;
			// As a click gets there: from the course, to a whole thousandth.
			const course = tracker.course();
			const forecast = course && headingTo({ ...course, at: time }, time + 100);
			if (!forecast) {
				missed++;
				continue;
			}
			const actual = targets(time + 100)[0]!;
			errors.push(
				Math.hypot(
					(forecast.x * 480) / 1000 - actual.x,
					(forecast.y * 270) / 1000 - actual.y,
				),
			);
		}
		errors.sort((a, b) => a - b);
		const mean = errors.reduce((sum, error) => sum + error, 0) / errors.length;
		const p95 = errors[Math.ceil(errors.length * 0.95) - 1];
		if (process.env.TEDIX_TRACKER_METRICS === "1")
			console.log(
				`${name} | ${errors.length} | ${mean.toFixed(2)} | ${p95?.toFixed(2)} | ${missed}`,
			);
		expect(missed).toBe(0);
		expect(mean).toBeLessThan(maxMeanError);
	});
}

test("the local planner can reuse the tracked point without scaling it twice", () => {
	const point = { x: 500, y: 512 };
	expect(followedPosition(point)).toContain("x 500, y 512");
	expect(followedPosition(point, { width: 1366, height: 768 })).toContain(
		"x 683, y 393",
	);
});

test("follows a small low-contrast target and rejects its old background", () => {
	let seed = 202;
	const random = () =>
		(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
	const x0 = 97 + Math.round(random() * 22);
	const y0 = 122 + Math.round(random() * 36);
	const ground = new Uint8Array(480 * 270).fill(146);
	for (let n = 0; n < 330; n++) {
		const x = random() * 480;
		const y = random() * 270;
		const radius = 3 + random() * 34;
		const shade = 150 + (random() - 0.5) * 106;
		for (
			let j = Math.max(0, Math.ceil(y - radius));
			j < Math.min(270, y + radius);
			j++
		)
			for (
				let i = Math.max(0, Math.ceil(x - radius));
				i < Math.min(480, x + radius);
				i++
			)
				if (Math.hypot(i - x, j - y) <= radius) ground[j * 480 + i] = shade;
	}
	for (let i = 0; i < ground.length; i++)
		ground[i] = Math.round(ground[i]! + (random() - 0.5) * 23);

	const picture = (x: number): Glance => {
		const light = ground.slice();
		for (let j = y0 - 6; j <= y0 + 6; j++)
			for (let i = Math.ceil(x - 6); i <= x + 6; i++) {
				const coverage = Math.max(
					0,
					Math.min(1, 6.4 - Math.hypot(x - i, y0 - j)),
				);
				const at = j * 480 + i;
				light[at] = Math.round(150 * coverage + light[at]! * (1 - coverage));
			}
		return { width: 480, height: 270, light };
	};

	const target = follow(picture(x0), place(x0, y0), 0)!;
	let seen = 0;
	for (let frame = 1; frame <= 20; frame++) {
		const x = x0 + frame * 6.6;
		target.next(picture(x), frame * 33);
		const found = target.place();
		if (!found) continue;
		expect(
			Math.hypot((found.x * 480) / 1000 - x, (found.y * 270) / 1000 - y0),
		).toBeLessThan(3);
		seen++;
	}
	expect(seen).toBeGreaterThanOrEqual(17);
	for (let frame = 21; frame <= 23; frame++) {
		target.next({ width: 480, height: 270, light: ground }, frame * 33);
		expect(target.place()).toBeUndefined();
	}
});

// Calculator on a 1440 by 900 screen: keys that differ only in their digit,
// with the ring Control Mac draws over the one it is about to click.
function keypad(ring?: { x: number; y: number }, moved = 0): Glance {
	const digits = ["111001001010010", "111101111101111", "111101111001111"];
	const screen = new Uint8Array(1440 * 900).fill(40);
	const dot = (x: number, y: number, shade: number) =>
		(screen[y * 1440 + x] = shade);
	for (let row = 0; row < 3; row++)
		digits.forEach((digit, column) => {
			const cx = 250 + column * 54 + moved;
			const cy = 620 + row * 54;
			for (let y = -24; y <= 24; y++)
				for (let x = -24; x <= 24; x++)
					if (Math.hypot(x, y) <= 24) dot(cx + x, cy + y, 90);
			const shown = digits[(column + row) % 3]!;
			for (let y = 0; y < 20; y++)
				for (let x = 0; x < 12; x++)
					if (shown[(y >> 2) * 3 + (x >> 2)] === "1")
						dot(cx - 6 + x, cy - 10 + y, 245);
		});
	if (ring)
		for (let y = -18; y < 18; y++)
			for (let x = -18; x < 18; x++) {
				const off = Math.abs(Math.hypot(x, y) - 11);
				const arrow = x > 0 && x < 15 && y > x * 0.35 && y < x * 0.9;
				if (off <= 2.5) dot(ring.x + x, ring.y + y, off <= 1.25 ? 108 : 255);
				if (arrow) dot(ring.x + x, ring.y + y, 108);
			}
	const light = new Uint8Array(480 * 300);
	for (let y = 0; y < 900; y++)
		for (let x = 0; x < 1440; x++)
			light[Math.floor(y / 3) * 480 + Math.floor(x / 3)]! +=
				screen[y * 1440 + x]! / 9;
	return { width: 480, height: 300, light };
}

test("its own ring does not move a still button to the one beside it", () => {
	for (let key = 0; key < 9; key++) {
		const at = { x: 250 + (key % 3) * 54, y: 620 + Math.floor(key / 3) * 54 };
		const asked = { x: (at.x * 1000) / 1440, y: (at.y * 1000) / 900 };
		const ours = [
			{
				x: ((at.x - 18) * 1000) / 1440,
				y: ((at.y - 18) * 1000) / 900,
				width: 36_000 / 1440,
				height: 36_000 / 900,
			},
		];
		// Where the click would go after these pictures, from the asked place.
		const after = (moved: (picture: number) => number) => {
			const button = follow(keypad(), asked, 0, ours)!;
			for (let i = 1; i <= 8; i++) button.next(keypad(at, moved(i)), i * 66);
			const found = button.place(180)!;
			return {
				x: ((found.x - asked.x) * 1440) / 1000,
				y: ((found.y - asked.y) * 900) / 1000,
			};
		};
		const still = after(() => 0);
		expect(Math.hypot(still.x, still.y)).toBeLessThan(3);
		// The window really moves under the ring.
		const gone = after((i) => (i > 3 ? 24 : 0));
		expect(Math.hypot(gone.x - 24, gone.y)).toBeLessThan(6);
	}
});

// Twenty round keys on a 1440 by 900 screen that differ only in their signs.
function keys(moved: { x: number; y: number }) {
	const screen = new Uint8Array(1440 * 900).fill(120);
	const box = (x: number, y: number, w: number, h: number, shade: number) => {
		for (let row = y; row < y + h; row++)
			screen.fill(shade, row * 1440 + x, row * 1440 + x + w);
	};
	box(270 + moved.x, 390 + moved.y, 230, 408, 32);
	let seed = 11;
	for (let row = 0; row < 5; row++)
		for (let column = 0; column < 4; column++) {
			const cx = 304 + column * 54 + moved.x;
			const cy = 547 + row * 54 + moved.y;
			for (let y = -24; y <= 24; y++)
				for (let x = -24; x <= 24; x++)
					if (Math.hypot(x, y) <= 24) box(cx + x, cy + y, 1, 1, 70);
			// A sign of its own, in three by four squares.
			for (let part = 0; part < 12; part++) {
				seed = (seed * 48271) % 2147483647;
				if (seed > 2147483647 * 0.45)
					box(
						cx - 8 + (part % 3) * 6,
						cy - 12 + Math.floor(part / 3) * 6,
						6,
						6,
						235,
					);
			}
		}
	const light = new Uint8Array(480 * 300);
	for (let y = 0; y < 900; y++)
		for (let x = 0; x < 1440; x++)
			light[Math.floor(y / 3) * 480 + Math.floor(x / 3)]! +=
				screen[y * 1440 + x]! / 9;
	return { width: 480, height: 300, light };
}

/** The pointer arrow, on the small picture. */
function pointing(picture: Glance, x: number, y: number): Glance {
	const light = picture.light.slice();
	for (let row = 0; row < 6; row++)
		for (let column = 0; column <= row * 0.7; column++)
			light[(Math.round(y / 3) + row) * 480 + Math.round(x / 3) + column] = 255;
	return { ...picture, light };
}

test("among look-alike keys it follows the right one or says it is lost", () => {
	const still = () => ({ x: 0, y: 0 });
	const moves = {
		slide: (i: number) => {
			const part = Math.max(0, Math.min(i - 4, 10));
			return { x: part * 13, y: part * -5 };
		},
		jump: (i: number) => (i > 5 ? { x: 90, y: -30 } : { x: 0, y: 0 }),
		sweep: still,
		dimmed: (i: number) => (i > 5 ? { x: 90, y: -30 } : { x: 0, y: 0 }),
	};
	const drawn = new Map<string, Glance>();
	const picture = (moved: { x: number; y: number }) => {
		const id = `${moved.x},${moved.y}`;
		const got = drawn.get(id) ?? keys(moved);
		drawn.set(id, got);
		return got;
	};
	const first = picture({ x: 0, y: 0 });
	for (const [move, to] of Object.entries(moves)) {
		let followed = 0;
		for (let key = 0; key < 20; key++) {
			const at = {
				x: 304 + (key % 4) * 54,
				y: 547 + Math.floor(key / 4) * 54,
			};
			const asked = { x: (at.x * 1000) / 1440, y: (at.y * 1000) / 900 };
			const button = follow(first, asked, 0)!;
			for (let i = 1; i <= 24; i++) {
				let now = picture(to(i));
				if (move === "dimmed" && i > 8)
					now = { ...now, light: now.light.map((shade) => shade * 0.75) };
				button.next(
					move === "sweep" && i < 22
						? pointing(now, at.x - 110 + i * 10, at.y - 20 + i * 2)
						: now,
					i * 66,
				);
			}
			const found = button.place();
			if (!found) continue;
			const off = Math.hypot(
				((found.x - asked.x) * 1440) / 1000 - to(24).x,
				((found.y - asked.y) * 900) / 1000 - to(24).y,
			);
			expect(`${move} ${key} ${off < 8}`).toBe(`${move} ${key} true`);
			followed++;
		}
		expect(followed).toBeGreaterThanOrEqual(18);
	}
});

test("a callout that goes along with it is not taken for the screen", () => {
	// The callout sits right of the cup, in each picture where it was moved to.
	const scene = (x: number, callout: number) => {
		const picture = table([{ x, y: 140 }]);
		for (let y = 135; y < 146; y++)
			picture.light.fill(255, y * 480 + callout + 6, y * 480 + callout + 70);
		return picture;
	};
	const ours = (x: number) => ({
		x: ((x + 6) * 1000) / 480,
		y: (135 * 1000) / 270,
		width: (64 * 1000) / 480,
		height: (11 * 1000) / 270,
	});
	const run = (covers: boolean) => {
		const cup = follow(table([{ x: 100, y: 140 }]), place(100, 140), 0, [
			ours(100),
		])!;
		let callout = 100;
		for (let i = 1; i <= 30; i++) {
			const x = 100 + Math.min(i, 20) * 5;
			cup.next(scene(x, callout), i * 33);
			const found = cup.place();
			if (!found) continue;
			const next = Math.round((found.x * 480) / 1000);
			if (covers) cup.cover([ours(callout), ours(next)]);
			callout = next;
		}
		const found = cup.place();
		return found && Math.round((found.x * 480) / 1000);
	};
	expect(run(true)).toBe(200);
	expect(run(false)).not.toBe(200);
});

// A list on a 1440 by 900 screen: rows with the same button at the right.
function list(gone?: number, scrolled = 0) {
	const screen = new Uint8Array(1440 * 900).fill(110);
	const box = (x: number, y: number, w: number, h: number, shade: number) => {
		for (let row = y; row < y + h; row++)
			screen.fill(shade, row * 1440 + x, row * 1440 + x + w);
	};
	box(300, 200, 420, 420, 235);
	const rows = Array.from({ length: 9 }, (_, i) => i).filter((i) => i !== gone);
	rows.forEach((_, i) => {
		const y = 230 + i * 45 - scrolled;
		if (y < 200) return;
		box(640, y, 60, 24, 70);
		box(655, y + 10, 30, 4, 240);
		box(300, y + 35, 420, 1, 190);
	});
	const light = new Uint8Array(480 * 300);
	for (let y = 0; y < 900; y++)
		for (let x = 0; x < 1440; x++)
			light[Math.floor(y / 3) * 480 + Math.floor(x / 3)]! +=
				screen[y * 1440 + x]! / 9;
	return { width: 480, height: 300, light };
}

test("a removed or scrolled list row does not send it to another button", () => {
	for (let row = 2; row < 8; row++) {
		const asked = {
			x: (670 * 1000) / 1440,
			y: ((242 + row * 45) * 1000) / 900,
		};
		for (const now of [list(row), list(undefined, 45), list(undefined, 90)]) {
			const button = follow(list(), asked, 0)!;
			for (let i = 1; i <= 8; i++) button.next(now, i * 66);
			// Lost, or still where it was. The next look decides what is there.
			const found = button.place();
			if (found) expect(Math.abs(found.y - asked.y)).toBeLessThan(2);
		}
	}
});

// Rows with one and the same button, each told apart by a name far to its left.
function named(ids: number[], pitch: number, labelX: number, down = 0): Glance {
	const light = new Uint8Array(480 * 300).fill(225);
	const box = (x: number, y: number, w: number, h: number, shade: number) => {
		for (let row = y; row < y + h; row++)
			light.fill(shade, row * 480 + x, row * 480 + x + w);
	};
	ids.forEach((id, i) => {
		const y = 46 + pitch * i + down;
		let seed = (id + 3) * 7919;
		for (let part = 0; part < 42; part++) {
			seed = (seed * 48271) % 2147483647;
			if (seed % 100 < 50)
				box(
					labelX + (part % 14) * 3,
					y - 4 + Math.floor(part / 14) * 3,
					3,
					3,
					40,
				);
		}
		box(303, y - 5, 24, 10, 90);
		box(309, y - 1, 12, 2, 245);
	});
	return { width: 480, height: 300, light };
}
const button = (y: number) => ({
	x: (315 * 1000) / 480,
	y: (y * 1000) / 300,
});

test("a row put in above does not leave it on another row's button", () => {
	const ids = [0, 1, 2, 3, 4, 5];
	const added = [0, 1, 9, 2, 3, 4, 5];
	for (const pitch of [12, 20, 34])
		for (const labelX of [20, 85, 220]) {
			const one = follow(named(ids, pitch, labelX), button(46 + pitch * 3), 0)!;
			for (let i = 1; i <= 8; i++) {
				one.next(named(added, pitch, labelX), i * 66);
				for (const found of [one.place(), one.place(100)])
					if (found) expect(found.y).toBeCloseTo(button(46 + pitch * 4).y, -1);
			}
		}
	// A list that is scrolled a little at a time is still followed.
	const one = follow(named(ids, 20, 85), button(146), 0)!;
	for (let i = 1; i <= 30; i++) {
		one.next(named(ids, 20, 85, Math.min(40, i * 3)), i * 66);
		expect(one.place()).toBeDefined();
	}
	expect(one.place()!.y).toBeCloseTo(button(186).y, 0);
	expect(one.doubtful()).toBe(false);
});

test("one long step is not taken for a speed it keeps", () => {
	const scene = (y: number) => table([{ x: 200, y }]);
	const cup = follow(scene(100), place(200, 100), 0)!;
	cup.next(scene(100), 66);
	cup.next(scene(120), 132);
	expect(cup.place(100)!.y).toBeCloseTo(place(200, 120).y, -1);
});

// Rows with one and the same button, told apart by five short or tall bars.
function barred(
	ids: number[],
	pitch: number,
	labelX: number,
	tall = 7,
): Glance {
	const light = new Uint8Array(480 * 300).fill(205);
	const box = (x: number, y: number, w: number, h: number, shade: number) => {
		for (let row = y; row < Math.min(300, y + h); row++)
			light.fill(shade, row * 480 + x, row * 480 + x + w);
	};
	box(55, 24, 306, 270, 246);
	ids.slice(0, 10).forEach((id, i) => {
		const y = 46 + pitch * i;
		box(65, y + Math.floor(pitch / 2) - 1, 286, 1, 160);
		box(303, y - 5, 24, 10, 65);
		box(309, y - 1, 12, 2, 249);
		for (let k = 0; k < 5; k++)
			box(labelX + 9 * k, y - 3, 6, (id >> k) & 1 ? tall : 3, 57);
	});
	return { width: 480, height: 300, light };
}

test("rows that differ in a few points do not swap under a click", () => {
	const ids = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
	const changed = {
		inserted: [0, 1, 17, 2, 3, 4, 5, 6, 7, 8],
		removed: [0, 2, 3, 4, 5, 6, 7, 8, 9],
		reordered: [0, 1, 2, 3, 4, 6, 5, 7, 8, 9],
	};
	for (const [pitch, labelX, tall] of [
		[20, 85, 7],
		[14, 150, 5],
		[27, 240, 6],
	] as const) {
		const row = 5;
		const at = button(46 + pitch * row);
		const draw = (rows: number[]) => barred(rows, pitch, labelX, tall);
		const planned = draw(ids);
		const run = (now: Glance) => {
			const one = follow(planned, at, 0)!;
			for (let i = 1; i <= 8; i++) one.next(now, i * 66);
			// The two checks before a click: pending, and again after a review.
			const guard = macGuard((canvas) => canvas as unknown as Glance);
			const picture = now as unknown as HTMLCanvasElement;
			return {
				found: one.place(),
				click: guard.check(picture, picture, [at], one.doubtful()),
			};
		};
		for (const rows of Object.values(changed)) {
			const { found, click } = run(draw(rows));
			expect(found).toBeUndefined();
			expect(click).toBe("changed");
		}
		// The same list, with capture noise, dimmed, and with a pointer in the row.
		let seed = 7;
		const noisy = planned.light.map((shade) =>
			Math.min(255, shade + ((seed = (seed * 48271) % 2147483647) % 17) - 8),
		);
		const pointer = pointing(planned, (labelX + 60) * 3, at.y * 0.9 - 9);
		for (const now of [
			planned,
			{ ...planned, light: noisy },
			{ ...planned, light: planned.light.map((shade) => shade * 0.7) },
			pointer,
		]) {
			const { found, click } = run(now);
			expect(found!.y).toBeCloseTo(at.y, -1);
			expect(click).toBe("same");
		}
	}
});

test("native row marks that vanish in the small picture still guard the click", () => {
	const width = 1920;
	const height = 1200;
	const at = button(126);
	const ids = [0, 1, 2, 3, 4, 5];
	const draw = (rows: number[], pointer = false) => {
		const light = new Uint8Array(width * height).fill(245);
		const box = (x: number, y: number, w: number, h: number, shade: number) => {
			for (let row = y; row < y + h; row++)
				light.fill(shade, row * width + x, row * width + x + w);
		};
		rows.forEach((id, row) => {
			const y = (46 + row * 20) * 4;
			box(1212, y - 20, 96, 40, 65);
			box(1236, y - 4, 48, 8, 249);
			// One glyph in a label changes by only two small strokes.
			for (const x of [95, 105, 115, 125]) box(x, y - 5, 2, 10, 40);
			box(129, y - 5 + id, 3, 2, 40);
			box(131, y + 4 - id, 3, 2, 40);
		});
		if (pointer) box(166, 496, 7, 18, 25);
		return { width, height, light };
	};
	const small = (native: Glance): Glance => ({
		width: width / 4,
		height: height / 4,
		light: Uint8Array.from({ length: (width * height) / 16 }, (_, i) => {
			const x = (i % (width / 4)) * 4;
			const y = Math.floor(i / (width / 4)) * 4;
			let sum = 0;
			for (let dy = 0; dy < 4; dy++)
				for (let dx = 0; dx < 4; dx++)
					sum += native.light[(y + dy) * width + x + dx]!;
			return sum / 16;
		}),
	});
	const planned = draw(ids);
	const first = small(planned);
	const run = (now: Glance) => {
		const tracker = follow(first, at, 0, [], {
			planned,
			current: () => now,
		})!;
		tracker.next(small(now), 66);
		const guard = macGuard(() => first);
		const unused = {} as HTMLCanvasElement;
		return {
			found: tracker.place(),
			click: guard.check(unused, unused, [at], tracker.doubtful()),
		};
	};
	for (const rows of [
		[0, 1, 2, 3, 5, 4],
		[0, 1, 6, 2, 3, 4, 5],
	]) {
		const { found, click } = run(draw(rows));
		expect(found).toBeUndefined();
		expect(click).toBe("changed");
	}
	const noisy = planned.light.map((shade, i) => shade + (i % 13) - 6);
	for (const now of [planned, draw(ids, true), { ...planned, light: noisy }]) {
		const { found, click } = run(now);
		expect(found?.y).toBeCloseTo(at.y, 0);
		expect(click).toBe("same");
	}
});
