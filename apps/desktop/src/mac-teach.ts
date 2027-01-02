/**
 * While a step is shown, the screen can scroll, reflow or close what the step
 * points at. This keeps the callout on its target, and takes it away once the
 * target is gone, so that it never points at something else. Nothing is
 * clicked: the person still does the step.
 */
import type { Place } from "./mac-picture";

const EVERY_MS = 100;
/** Less than this, in thousandths, is not worth moving the callout for. */
const STAYS = 3;
/** Behind a tooltip for a moment is not gone. */
const GONE_MS = 700;

export async function keepPointing(input: {
	/** Where the callout points now. */
	from: Place;
	/** Where the target is by now, if it can be seen. */
	place: () => Place | undefined;
	/** A look-alike may already have replaced the target. */
	doubtful?: () => boolean;
	move: (to: Place) => void | Promise<void>;
	/** Called once. Nothing is moved after it. */
	gone: () => void;
	signal: AbortSignal;
	/** Whether the picture is usable for moving or retiring the callout. */
	ready?: () => boolean;
	/** Replaced by tests. */
	now?: () => number;
	wait?: (ms: number) => Promise<void>;
}): Promise<void> {
	const now = input.now ?? (() => performance.now());
	const wait =
		input.wait ?? ((ms: number) => new Promise((go) => setTimeout(go, ms)));
	let shown = input.from;
	/** A target that could never be followed says nothing about being gone. */
	let found = false;
	let missingSince: number | undefined;
	while (!input.signal.aborted) {
		if (input.ready?.() === false) {
			missingSince = undefined;
			await wait(EVERY_MS);
			continue;
		}
		if (input.doubtful?.()) return input.gone();
		const here = input.place();
		if (here) {
			found = true;
			missingSince = undefined;
			if (Math.hypot(here.x - shown.x, here.y - shown.y) > STAYS) {
				shown = here;
				await input.move(here);
			}
		} else if (found) {
			missingSince ??= now();
			if (now() - missingSince >= GONE_MS) return input.gone();
		}
		await wait(EVERY_MS);
	}
}
