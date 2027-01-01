import { changedPoints, type Glance } from "./mac-picture";
import { without, type Area } from "./mac-show";

export type Reaction = {
	own: Area[];
	before?: Glance;
	/** The step opens an app, a page or a menu, which draws in stages. */
	opens?: boolean;
	/** Points that kept changing before the step, like a spinner or a video. */
	restless?: Uint8Array;
};

/**
 * An area where something changes in each of three spans this long keeps
 * moving by itself. Areas are blocks of this many points a side: a spinner's
 * single points rest for a moment, the block it turns in does not.
 */
const RESTLESS_BLOCK = 8;
const RESTLESS_SPAN_MS = 500;
const DIFFERENT = 15;

/** Points that differ clearly, leaving out those that move by themselves. */
function moved(a: Glance, b: Glance, restless?: Uint8Array) {
	if (!restless || restless.length !== b.light.length)
		return changedPoints(a, b);
	if (a.width !== b.width || a.height !== b.height) return b.width * b.height;
	let changed = 0;
	for (let i = 0; i < a.light.length; i++)
		if (!restless[i] && Math.abs(a.light[i]! - b.light[i]!) >= DIFFERENT)
			changed++;
	return changed;
}

export type MacDelivery = {
	sentAt: number;
	sendingMs: number;
	/** Undefined for the whole picture; null if the target bounds are unknown. */
	scope?: Area | null;
	/** The panel can shrink or move between review and dispatch. */
	own?: Area[];
	preparedAt?: number;
	/** The step opens an app, a page or a menu. */
	opens?: boolean;
};

export type MissingEffect =
	| "noActionSent"
	| "unknownTargetBounds"
	| "noFrameBeforeSend"
	| "noFrameAfterSend"
	| "frameSizeChanged"
	| "noVisibleChange";

/** How long a screen that stays quiet is taken as still. */
const STILL_AFTER_PICTURE_MS = 300;
const STILL_FIRST_MS = 1000;
/** After a step changed the picture, this long without another one is still. */
const STILL_AFTER_CHANGE_MS = 200;

/** Observe the existing stream, without waiting for the picture to settle. */
export function firstVisibleChange(
	sentAt: number,
	baseline: Glance | undefined,
	scope: Area | null | undefined,
	mask: (picture: Glance, at: number) => Glance,
	seen: (at: number) => void,
) {
	let baselineAt = -Infinity;
	let maskedBaseline: Glance | undefined;
	let missing: MissingEffect = "noFrameAfterSend";
	return {
		observe(picture: Glance, at: number) {
			if (scope === null) return false;
			if (at <= sentAt) {
				baseline = picture;
				baselineAt = at;
				maskedBaseline = undefined;
				return false;
			}
			if (!baseline) return false;
			if (
				baseline.width !== picture.width ||
				baseline.height !== picture.height
			) {
				if (missing !== "noVisibleChange") missing = "frameSizeChanged";
				return false;
			}
			missing = "noVisibleChange";
			maskedBaseline ??= mask(baseline, baselineAt);
			if (!changedPoints(maskedBaseline, mask(picture, baselineAt), scope))
				return false;
			seen(at);
			return true;
		},
		missing(): MissingEffect {
			if (scope === null) return "unknownTargetBounds";
			if (!baseline) return "noFrameBeforeSend";
			return missing;
		},
	};
}

/** One consumer of the same stream used to track moving targets. */
export function screenFrames() {
	let newest = -Infinity;
	let notify: ((picture: Glance, at: number) => void) | undefined;
	let cancel: (() => void) | undefined;
	// Which points changed from one picture to the next, per half second:
	// the running one first, then the three before it.
	let previous: Glance | undefined;
	let spans: Uint8Array[] = [];
	let spanStart = -Infinity;
	return {
		observe(picture: Glance, at: number) {
			newest = at;
			const size = picture.light.length;
			if (
				previous?.width !== picture.width ||
				previous.height !== picture.height
			) {
				spans = Array.from({ length: 4 }, () => new Uint8Array(size));
				spanStart = at;
			} else {
				for (let n = 0; n < 4 && at >= spanStart + RESTLESS_SPAN_MS; n++) {
					spans.unshift(spans.pop()!.fill(0));
					spanStart = n === 3 ? at : spanStart + RESTLESS_SPAN_MS;
				}
				const now = spans[0]!;
				for (let i = 0; i < size; i++)
					if (Math.abs(previous.light[i]! - picture.light[i]!) >= DIFFERENT)
						now[i] = 1;
			}
			previous = picture;
			notify?.(picture, at);
		},
		/**
		 * The points in areas that changed in each of the last three half
		 * seconds, like a spinner, a video or a blinking cursor, and the areas
		 * right around them. Taken right before a step is sent, so that they do
		 * not make the step wait for the screen to calm. What a step itself
		 * changes is over sooner and is not among them.
		 */
		restless() {
			const mask = new Uint8Array(previous?.light.length ?? 0);
			const [, ...past] = spans;
			if (!previous || past.length < 3) return mask;
			const { width, height } = previous;
			const across = Math.ceil(width / RESTLESS_BLOCK);
			const down = Math.ceil(height / RESTLESS_BLOCK);
			// One bit per span in which the block changed.
			const blocks = new Uint8Array(across * down);
			past.forEach((span, n) => {
				for (let i = 0; i < span.length; i++)
					if (span[i])
						blocks[
							Math.floor(i / width / RESTLESS_BLOCK) * across +
								Math.floor((i % width) / RESTLESS_BLOCK)
						]! |= 1 << n;
			});
			for (let row = 0; row < down; row++)
				for (let column = 0; column < across; column++) {
					if (blocks[row * across + column] !== 7) continue;
					const left = Math.max(0, (column - 1) * RESTLESS_BLOCK);
					const right = Math.min(width, (column + 2) * RESTLESS_BLOCK);
					const top = Math.max(0, (row - 1) * RESTLESS_BLOCK);
					const bottom = Math.min(height, (row + 2) * RESTLESS_BLOCK);
					for (let y = top; y < bottom; y++)
						mask.fill(1, y * width + left, y * width + right);
				}
			return mask;
		},
		stop() {
			cancel?.();
		},
		isFresh(now: number) {
			return now - newest <= 250;
		},
		// During sustained input, stop on a still or missing picture. Give
		// slow patterns a full cycle and allow for the helper to start.
		watchCycle(start: number, cycleMs: number, own: Area[], stop: () => void) {
			const grace = Math.max(1500, cycleMs + 500);
			let baseline: Glance | undefined;
			let changedAt = start;
			let timer = setTimeout(expired, grace);
			function clear() {
				clearTimeout(timer);
				notify = cancel = undefined;
			}
			function expired() {
				clear();
				stop();
			}
			cancel = clear;
			notify = (picture, at) => {
				if (at < changedAt) return;
				if (at - changedAt >= grace) return expired();
				const now = without(picture, own);
				if (baseline && changedPoints(baseline, now) < 2) return;
				baseline = now;
				changedAt = at;
				clearTimeout(timer);
				timer = setTimeout(expired, grace);
			};
			return clear;
		},
		after(start: number, action?: Reaction) {
			return new Promise<boolean>((resolve, reject) => {
				const before = action?.before && without(action.before, action.own);
				let last: Glance | undefined;
				let calmSince = start;
				// A Mac busy with a build or a call can take seconds to send the
				// next picture. Frames normally arrive well inside this limit.
				const timer = setTimeout(() => end(Error("No fresh frame")), 8000);
				function end(error?: Error, unchanged = false) {
					clearTimeout(timer);
					clearTimeout(still);
					clearTimeout(quiet);
					notify = cancel = undefined;
					if (error) reject(error);
					else resolve(unchanged);
				}
				cancel = () => end(Error("Interrupted"));
				// A screen that does not change sends no new picture, as while a
				// task is paused, and a resumed run has not seen one yet. What
				// the shared picture shows is then still what is there. Once the
				// stream has delivered a picture, a change would follow within a
				// few frames, so a short quiet is enough.
				const still = action
					? undefined
					: setTimeout(
							() => end(),
							newest > -Infinity ? STILL_AFTER_PICTURE_MS : STILL_FIRST_MS,
						);
				// A still screen sends no pictures, so after the step's change
				// has shown, a short time without another picture means it is done.
				let quiet: ReturnType<typeof setTimeout> | undefined;
				notify = (picture, at) => {
					if (at < start) return;
					if (!action) return end();
					clearTimeout(quiet);
					const now = without(picture, action.own);
					if (!last || moved(last, now, action.restless) >= 2) calmSince = at;
					last = now;
					// Only shorten the wait for a visible response that has settled.
					// Keep the full grace period for slow apps and tiny changes.
					const difference = before && moved(before, now, action.restless);
					if (at - start < 750) {
						if ((difference ?? 0) >= 2 && !action.opens)
							quiet = setTimeout(() => end(), STILL_AFTER_CHANGE_MS);
						if (at - calmSince < 100) return;
						if ((difference ?? 0) < 2 && at - start < 250) return;
					}
					end(undefined, difference === 0);
				};
			});
		},
	};
}

/** Decode at most one JPEG at a time. Empty updates confirm the last image. */
export function latestPictures(
	decode: (bytes: Uint8Array) => Promise<ImageBitmap>,
	draw: (image: ImageBitmap) => void,
	failed: () => void,
) {
	let last: ImageBitmap | undefined;
	let pending: Uint8Array | undefined;
	let busy = false;
	let closed = false;
	function stop() {
		closed = true;
		pending = undefined;
		last?.close();
		last = undefined;
	}
	const superseded = () => !!pending?.length;
	async function read() {
		busy = true;
		try {
			while (pending) {
				const bytes = pending;
				pending = undefined;
				if (bytes.length) {
					const image = await decode(bytes);
					if (closed) return image.close();
					if (superseded()) {
						image.close();
						continue;
					}
					last?.close();
					last = image;
				}
				if (last) draw(last);
			}
		} catch {
			if (!closed) {
				stop();
				failed();
			}
		} finally {
			busy = false;
		}
	}
	return {
		stop,
		push(bytes?: Uint8Array) {
			if (closed) return;
			if (!bytes) {
				stop();
				return failed();
			}
			if (bytes.length || !pending) pending = bytes;
			if (!busy) void read();
		},
	};
}
