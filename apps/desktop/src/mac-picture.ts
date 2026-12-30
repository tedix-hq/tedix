/**
 * Compares two pictures of the shared screen on this Mac, without a model.
 * Runs in the page that holds the picture.
 */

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
export function changedPoints(a: Glance, b: Glance): number {
	if (a.width !== b.width || a.height !== b.height) return b.width * b.height;
	let changed = 0;
	for (let i = 0; i < a.light.length; i++)
		if (Math.abs(a.light[i]! - b.light[i]!) >= DIFFERENT) changed++;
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
	video: HTMLVideoElement,
	skipTop = 0,
	points = GLANCE_WIDTH,
): Glance | undefined {
	const { videoWidth: width, videoHeight: full } = video;
	const top = Math.round(full * skipTop);
	const height = full - top;
	if (!width || height <= 0) return undefined;
	return grey(
		video,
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

/** Where something was, when, and how fast it moves. */
export interface Heading extends Place {
	/** Thousandths in a millisecond. */
	speed: Place;
	/** `Date.now()` of the picture that showed it there. */
	at: number;
}

/** Where it is at this time, if it goes on like that. */
export const headingTo = ({ x, y, speed, at }: Heading, time: number) => ({
	x: Math.round(x + speed.x * (time - at)),
	y: Math.round(y + speed.y * (time - at)),
});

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
		): PlaceState {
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
