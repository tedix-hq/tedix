/**
 * Compares two pictures of the shared screen on this Mac, without a model.
 * Runs in the page that holds the picture.
 */

import type { Area } from "./mac-show";

/** A small grey copy of a picture. */
export interface Glance {
	width: number;
	height: number;
	light: Uint8Array | Uint8ClampedArray;
}

/** Less than this is noise from scaling. */
const DIFFERENT = 15;
const GLANCE_WIDTH = 256;

/** How many points of the two copies differ clearly. */
export function changedPoints(
	a: Glance,
	b: Glance,
	region?: Area,
	minimumDifference = DIFFERENT,
): number {
	if (a.width !== b.width || a.height !== b.height) return b.width * b.height;
	let changed = 0;
	if (region) {
		const { width, height } = a;
		const left = Math.max(0, Math.floor((region.x * width) / 1000));
		const right = Math.min(
			width,
			Math.ceil(((region.x + region.width) * width) / 1000),
		);
		const top = Math.max(0, Math.floor((region.y * height) / 1000));
		const bottom = Math.min(
			height,
			Math.ceil(((region.y + region.height) * height) / 1000),
		);
		for (let y = top; y < bottom; y++) {
			for (let i = y * width + left; i < y * width + right; i++) {
				if (Math.abs(a.light[i]! - b.light[i]!) >= minimumDifference) changed++;
			}
		}
		return changed;
	}
	for (let i = 0; i < a.light.length; i++)
		if (Math.abs(a.light[i]! - b.light[i]!) >= minimumDifference) changed++;
	return changed;
}

function grey(
	source: CanvasImageSource,
	from: { x: number; y: number; width: number; height: number },
	width: number,
	height: number,
): Glance {
	const canvas = new OffscreenCanvas(width, height);
	const context = canvas.getContext("2d", { willReadFrequently: true })!;
	context.imageSmoothingQuality = "high";
	context.drawImage(
		source,
		from.x,
		from.y,
		from.width,
		from.height,
		0,
		0,
		width,
		height,
	);
	const { data } = context.getImageData(0, 0, width, height);
	const light = new Uint8Array(width * height);
	for (let i = 0; i < light.length; i++)
		light[i] =
			(data[i * 4]! * 77 + data[i * 4 + 1]! * 150 + data[i * 4 + 2]! * 29) >> 8;
	return { width, height, light };
}

/**
 * The whole picture, small. `skipTop` leaves out that part of its height: the
 * menu bar of a shared display has a clock that says nothing about the work.
 */
export function glance(
	source: HTMLVideoElement | HTMLCanvasElement,
	skipTop = 0,
	points = GLANCE_WIDTH,
): Glance | undefined {
	const [width, full] =
		"videoWidth" in source
			? [source.videoWidth, source.videoHeight]
			: [source.width, source.height];
	const top = Math.round(full * skipTop);
	const height = full - top;
	if (!width || height <= 0) return undefined;
	return grey(
		source,
		{ x: 0, y: top, width, height },
		points,
		Math.max(1, Math.round((height / width) * points)),
	);
}

/** A point of the picture in thousandths, as the screen planner gives it. */
export interface Place {
	x: number;
	y: number;
}

/** How something moves from where it is: straight on, bending, or round. */
export interface Course extends Place {
	/** Thousandths in a millisecond. */
	speed: Place;
	/** How the speed changes in a millisecond. Without it, it goes straight on. */
	push?: Place;
	/**
	 * It circles or swings this fast, in radians a millisecond. Across and
	 * down can differ, as in a figure of eight.
	 */
	turn?: Place;
}

/** Where something was, when, and how it moves. */
export interface Heading extends Course {
	/** `Date.now()` of the picture that showed it there. */
	at: number;
}

/** A bend is only known for this far ahead. After that it goes straight on. */
const BEND_MS = 220;

/** How far it gets in one direction in `ms`. */
function along(speed: number, push: number, turn: number, ms: number): number {
	const bend = Math.min(ms, BEND_MS);
	const straight = ms - bend;
	if (!turn) return speed * ms + push * ((bend * bend) / 2 + bend * straight);
	const swing = Math.sin(turn * bend) / turn;
	return (
		speed * (swing + Math.cos(turn * bend) * straight) +
		push * ((1 - Math.cos(turn * bend)) / turn ** 2 + swing * straight)
	);
}

/** Where it is `ms` later, if it goes on like that. */
export const courseTo = (
	{ x, y, speed, push, turn }: Course,
	ms: number,
): Place => ({
	x: x + along(speed.x, push?.x ?? 0, turn?.x ?? 0, ms),
	y: y + along(speed.y, push?.y ?? 0, turn?.y ?? 0, ms),
});

/** Where it is at this time, if it goes on like that. */
export function headingTo(heading: Heading, time: number): Place {
	const { x, y } = courseTo(heading, time - heading.at);
	return { x: Math.round(x), y: Math.round(y) };
}

const PLACE_WIDTH = 0.08;
const NEARBY = 30;
/** A step in brightness that is the outline of something. */
const OUTLINE = 20;
/** A blinking text cursor has fewer changed outline points than this. */
const FEW = 80;
/** This part of the outlines has to be different. */
const PART = 0.25;

/**
 * True when other things are drawn there. Compares outlines, not colours: a
 * button that is lit up is still the same button, one with other words is not.
 */
export function otherContent(a: Glance, b: Glance): boolean {
	if (a.width !== b.width || a.height !== b.height) return true;
	let outlines = 0;
	let changed = 0;
	for (let i = 0; i < a.light.length; i++) {
		if ((i + 1) % a.width === 0) continue;
		const before = a.light[i + 1]! - a.light[i]!;
		const now = b.light[i + 1]! - b.light[i]!;
		if (Math.max(Math.abs(before), Math.abs(now)) < OUTLINE) continue;
		outlines++;
		if (Math.abs(before - now) >= OUTLINE) changed++;
	}
	return changed >= FEW && changed >= outlines * PART;
}

/** What is around one point: 8 % of the width, half as high. */
function around(canvas: HTMLCanvasElement, { x, y }: Place): Glance {
	const width = Math.max(32, Math.round(canvas.width * PLACE_WIDTH));
	const height = Math.round(width / 2);
	const place = {
		x: Math.round((x / 1000) * canvas.width - width / 2),
		y: Math.round((y / 1000) * canvas.height - height / 2),
		width,
		height,
	};
	return grey(canvas, place, width, height);
}

/** Puts these parts of an earlier picture back, in thousandths. */
export function keepParts(
	now: HTMLCanvasElement,
	before: HTMLCanvasElement,
	parts: (Place & { width: number; height: number })[],
) {
	const context = now.getContext("2d")!;
	for (const part of parts) {
		const x = Math.floor((part.x / 1000) * now.width);
		const y = Math.floor((part.y / 1000) * now.height);
		const width = Math.ceil((part.width / 1000) * now.width) + 1;
		const height = Math.ceil((part.height / 1000) * now.height) + 1;
		context.drawImage(before, x, y, width, height, x, y, width, height);
	}
}

export type PlaceState =
	/** Go on. */
	| "same"
	/** Something else is there now. Drop the action and plan it again. */
	| "changed"
	/** It keeps changing here, like a video. Let the person decide. */
	| "moving";

/**
 * Drops an action when the screen it was planned on has changed where it would
 * click. `look` is only replaced by tests.
 */
export function macGuard(
	look: (canvas: HTMLCanvasElement, place: Place) => Glance = around,
) {
	let dropped: Place | undefined;
	return {
		/**
		 * `planned` is the picture the model saw, `now` a new one drawn the same
		 * way and at the same size. `places` are the points it clicks or drags.
		 * Typing, keys, scrolling and opening an app have none.
		 */
		check(
			planned: HTMLCanvasElement,
			now: HTMLCanvasElement,
			places: Place[],
			/** The followed target may be a look-alike, which looks unchanged here. */
			doubtful = false,
		): PlaceState {
			if (doubtful) return "changed";
			const place = places.find((point) =>
				otherContent(look(planned, point), look(now, point)),
			);
			if (!place) {
				dropped = undefined;
				return "same";
			}
			const again =
				dropped &&
				Math.hypot(dropped.x - place.x, dropped.y - place.y) <= NEARBY;
			dropped = place;
			return again ? "moving" : "changed";
		},
	};
}

type Box = {
	left: number;
	top: number;
	right: number;
	bottom: number;
	count: number;
};

/** The area where two pictures differ by more than one level of capture noise. */
export function changedBox(
	a: Uint8ClampedArray,
	b: Uint8ClampedArray,
	width: number,
) {
	let box: Box | undefined;
	for (let i = 0; i < a.length; i += 4) {
		if (
			Math.abs(a[i]! - b[i]!) <= 1 &&
			Math.abs(a[i + 1]! - b[i + 1]!) <= 1 &&
			Math.abs(a[i + 2]! - b[i + 2]!) <= 1
		)
			continue;
		const x = (i / 4) % width;
		const y = Math.floor(i / 4 / width);
		if (!box) box = { left: x, top: y, right: x, bottom: y, count: 0 };
		box.left = Math.min(box.left, x);
		box.right = Math.max(box.right, x);
		box.bottom = y;
		box.count++;
	}
	return box;
}

const differs = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) =>
	Math.abs(a[i]! - b[i]!) > 1 ||
	Math.abs(a[i + 1]! - b[i + 1]!) > 1 ||
	Math.abs(a[i + 2]! - b[i + 2]!) > 1;

/** How many differing pixels have another one right after or below them. */
export function touching(
	a: Uint8ClampedArray,
	b: Uint8ClampedArray,
	width: number,
) {
	let count = 0;
	for (let i = 0; i < a.length; i += 4) {
		if (!differs(a, b, i)) continue;
		const x = (i / 4) % width;
		// The one to the right and the three below; those before saw this one.
		const beside = [
			x + 1 < width && i + 4,
			x > 0 && i + (width - 1) * 4,
			i + width * 4,
			x + 1 < width && i + (width + 1) * 4,
		].some((j) => j !== false && j < a.length && differs(a, b, j));
		if (beside) count++;
	}
	return count;
}

/** The largest difference in one colour level between two pictures. */
export function largestDifference(a: Uint8ClampedArray, b: Uint8ClampedArray) {
	let most = 0;
	for (let i = 0; i < a.length; i += 4)
		most = Math.max(
			most,
			Math.abs(a[i]! - b[i]!),
			Math.abs(a[i + 1]! - b[i + 1]!),
			Math.abs(a[i + 2]! - b[i + 2]!),
		);
	return most;
}

/**
 * Whether the picture a proposal was planned from still shows the same thing.
 * `later` are pictures taken after `now`, a moment apart. A pixel that is
 * back to the planned picture in one of them was blinking, like a text
 * cursor. A pixel next to something that keeps changing between them runs on
 * its own, like a spinner or a video. Whatever else differs is a change, down
 * to one digit. "unsettled" asks for one more picture: a cursor blinks about
 * twice a second, so a small difference may still go back.
 */
export function proposalPictureState(
	width: number,
	planned: Uint8ClampedArray,
	now: Uint8ClampedArray,
	...later: Uint8ClampedArray[]
): "same" | "changed" | "unsettled" {
	if (!width || planned.length !== now.length) return "changed";
	if (later.some((look) => look.length !== now.length)) return "changed";
	const changed = changedBox(planned, now, width);
	if (!changed) return "same";
	const wide = changed.right - changed.left + 1;
	const high = changed.bottom - changed.top + 1;
	// One solid thin bar is a cursor that went on or off.
	if (wide <= 2 && high >= 8 && high <= 96 && changed.count === wide * high)
		return "same";
	// A few single pixels far from each other are capture noise: anything
	// drawn, down to a dot or a thin stroke, changes pixels side by side.
	if (changed.count <= 64 && !touching(planned, now, width)) return "same";
	// So is a difference too faint to see, and a faint solid hairline across,
	// like the edge a window draws when it comes to the front. Text, a digit
	// or a selection differs by far more levels.
	const most = largestDifference(planned, now);
	if (most <= 3) return "same";
	if (high <= 2 && wide >= 16 && most <= 12 && changed.count === wide * high)
		return "same";
	if (!later.length) return "unsettled";
	// Cells of 8 by 8 pixels where anything moved between two looks.
	const across = Math.ceil(width / 8);
	const down = Math.ceil(planned.length / 4 / width / 8);
	const moving = new Uint8Array(across * down);
	const looks = [now, ...later];
	for (let k = 1; k < looks.length; k++)
		for (let i = 0; i < now.length; i += 4)
			if (differs(looks[k - 1]!, looks[k]!, i))
				moving[
					(((i / 4 / width) | 0) >> 3) * across + (((i / 4) % width) >> 3)
				] = 1;
	const near = (x: number, y: number) => {
		for (let v = Math.max(0, y - 1); v <= Math.min(down - 1, y + 1); v++)
			for (let h = Math.max(0, x - 1); h <= Math.min(across - 1, x + 1); h++)
				if (moving[v * across + h]) return true;
		return false;
	};
	let stays = 0;
	for (let i = 0; i < now.length; i += 4) {
		if (!differs(planned, now, i)) continue;
		if (later.some((look) => !differs(planned, look, i))) continue;
		if (near(((i / 4) % width) >> 3, ((i / 4 / width) | 0) >> 3)) continue;
		stays++;
	}
	if (!stays) return "same";
	// More than a cursor can cover will not go back.
	return stays > 1200 ? "changed" : "unsettled";
}

/**
 * Pixels stay in memory for the comparison only. Never keep or send them.
 * With `scope`, only that part of the picture, in thousandths of it, without
 * its edge and rounded corners: those show what is behind a window.
 */
export function picturePixels(
	canvas: HTMLCanvasElement,
	scope?: Place & { width: number; height: number },
) {
	const edge = scope ? 2 : 0;
	const left = Math.max(
		0,
		Math.ceil(((scope?.x ?? 0) / 1000) * canvas.width) + edge,
	);
	const top = Math.max(
		0,
		Math.ceil(((scope?.y ?? 0) / 1000) * canvas.height) + edge,
	);
	const right = scope
		? Math.min(
				canvas.width,
				Math.floor(((scope.x + scope.width) / 1000) * canvas.width) - edge,
			)
		: canvas.width;
	const bottom = scope
		? Math.min(
				canvas.height,
				Math.floor(((scope.y + scope.height) / 1000) * canvas.height) - edge,
			)
		: canvas.height;
	const width = Math.max(1, right - left);
	const height = Math.max(1, bottom - top);
	const data = canvas
		.getContext("2d")!
		.getImageData(left, top, width, height).data;
	const corner = scope ? Math.min(32, width >> 2, height >> 2) : 0;
	for (let y = 0; y < corner; y++)
		for (const row of [y, height - 1 - y]) {
			data.fill(0, row * width * 4, (row * width + corner) * 4);
			data.fill(0, (row * width + width - corner) * 4, (row + 1) * width * 4);
		}
	return { width, left, top, data };
}
