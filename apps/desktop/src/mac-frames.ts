import { changedPoints, type Glance } from "./mac-picture";
import { without, type Area } from "./mac-show";

export type Reaction = { own: Area[]; before?: Glance };

/** One consumer of the same stream used to track moving targets. */
export function screenFrames() {
	let newest = -Infinity;
	let notify: ((picture: Glance, at: number) => void) | undefined;
	let cancel: (() => void) | undefined;
	return {
		observe(picture: Glance, at: number) {
			newest = at;
			notify?.(picture, at);
		},
		stop() {
			cancel?.();
		},
		isFresh(now: number) {
			return now - newest <= 250;
		},
		after(start: number, action?: Reaction) {
			return new Promise<boolean>((resolve, reject) => {
				const before = action?.before && without(action.before, action.own);
				let last: Glance | undefined;
				let calmSince = start;
				const timer = setTimeout(() => end(Error("No fresh frame")), 2500);
				function end(error?: Error, unchanged = false) {
					clearTimeout(timer);
					notify = cancel = undefined;
					if (error) reject(error);
					else resolve(unchanged);
				}
				cancel = () => end(Error("Interrupted"));
				notify = (picture, at) => {
					if (at < start) return;
					if (!action) return end();
					const now = without(picture, action.own);
					if (!last || changedPoints(last, now) >= 2) calmSince = at;
					last = now;
					// Only shorten the wait for a visible response that has settled.
					// Keep the full grace period for slow apps and tiny changes.
					const difference = before && changedPoints(before, now);
					if (at - start < 750) {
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
