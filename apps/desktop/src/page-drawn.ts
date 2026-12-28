import { setTimeout as delay } from "node:timers/promises";

// Chromium scrolls and animates off the page's own thread, and the page hears
// of it only when it next draws. On a busy computer a look taken right after a
// picture can still be the one from before it, and black out the wrong place.

/** How long a page gets to draw before a picture of it counts as unproven. */
const DRAW_WAIT_MS = 5000;
/** A page that is not shown draws nothing; a late change gets this long. */
const UNSHOWN_MS = 300;

/** Runs in the page. The second frame began after this was asked for. */
function drawTwice(): boolean | Promise<boolean> {
	if (document.visibilityState !== "visible") return false;
	return new Promise((done) =>
		requestAnimationFrame(() => requestAnimationFrame(() => done(true))),
	);
}

/**
 * Ask after taking a picture and before the look that confirms it. False when
 * the page did not answer in time, so nothing can be confirmed.
 */
export async function pageCaughtUp(page: Electron.WebContents) {
	const timer = new AbortController();
	const answered = async () => {
		const drew = await page.executeJavaScriptInIsolatedWorld(101, [
			{ code: `(${drawTwice.toString()})()` },
		]);
		if (!drew) await delay(UNSHOWN_MS);
		return true;
	};
	try {
		return await Promise.race([
			answered(),
			delay(DRAW_WAIT_MS, false, { signal: timer.signal }),
		]);
	} catch {
		return false;
	} finally {
		timer.abort();
	}
}

const scrolled = new WeakMap<Electron.WebContents, { times: number }>();

/**
 * Wheel and touch input the page has had. It can scroll there and back before
 * the page hears of either, so a picture taken across any of it does not count.
 * Read it before the first look and again after the last.
 */
export function scrollInputs(page: Electron.WebContents) {
	let count = scrolled.get(page);
	if (!count) {
		const fresh = { times: 0 };
		scrolled.set(page, (count = fresh));
		page.on("input-event", (_event, { type }) => {
			if (/^(mouseWheel|gesture|touch)/.test(type)) fresh.times++;
		});
	}
	return count.times;
}
