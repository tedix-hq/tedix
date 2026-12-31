/*
 * Visual-viewport geometry, published as document-level custom properties.
 *
 * `100dvh` is the LARGEST viewport unit: it deliberately does not shrink when
 * a software keyboard opens, so a shell sized in `dvh` pushes its bottom-most
 * chrome (the chat composer) underneath the iOS keyboard. `window.visualViewport`
 * is the only surface that reports the actually-visible rectangle, so the shell
 * is sized from these tokens instead and `100dvh` survives only as their
 * pre-JS default in `styles.css`.
 *
 * Installed once per document from `index.html`, not from a React effect: the
 * listener is document-scoped, must outlive every route, and must not be torn
 * down and re-installed by StrictMode's double-invoked effects.
 */

const HEIGHT_PROPERTY = "--viewport-tedix-height";
const TOP_PROPERTY = "--viewport-tedix-top";
const BOTTOM_PROPERTY = "--viewport-tedix-bottom";
/** On `<html>` while a touch keyboard is up, so bottom tabs can step aside. */
const KEYBOARD_ATTRIBUTE = "data-touch-keyboard";
/** Taller than any browser bar that slides in, shorter than any keyboard. */
const KEYBOARD_MIN_HEIGHT = 150;

/** Keep the field and its submit button together in the visible scrollport. */
function revealComment(field: HTMLTextAreaElement, viewport: VisualViewport) {
	const form = field.form;
	const post = form?.querySelector("[data-comment-submit]");
	if (!form || !post) return;

	for (let parent = form.parentElement; parent; parent = parent.parentElement) {
		if (!["auto", "scroll"].includes(getComputedStyle(parent).overflowY))
			continue;
		const port = parent.getBoundingClientRect();
		const input = field.getBoundingClientRect();
		const button = post.getBoundingClientRect();
		const top = Math.max(viewport.offsetTop, port.top);
		const bottom = Math.min(viewport.offsetTop + viewport.height, port.bottom);
		const start = Math.min(input.top, button.top);
		const end = Math.max(input.bottom, button.bottom);
		const delta = end > bottom ? end - bottom + 8 : Math.min(0, start - top);
		if (delta && end - start <= bottom - top)
			parent.scrollBy({ top: delta, behavior: "instant" });
	}
}

/**
 * Publishes `--viewport-tedix-{height,top,bottom}` on `<html>` and keeps them
 * current while the visual viewport moves. Returns a teardown that removes the
 * listeners and the properties.
 *
 * A no-op where `visualViewport` is unavailable — the CSS defaults already
 * describe a browser with no software keyboard to account for.
 */
export function installViewportMetrics(): () => void {
	const viewport = globalThis.window?.visualViewport;
	if (!viewport) return () => {};

	const root = document.documentElement;
	let frame = 0;
	let previousHeight = viewport.height;
	let previousBottom = viewport.offsetTop + viewport.height;
	let commentChanged = false;
	let tallest = { width: window.innerWidth, height: viewport.height };

	const publish = () => {
		frame = 0;
		const bottom = viewport.offsetTop + viewport.height;
		const shrinking =
			viewport.height < previousHeight || bottom < previousBottom;
		previousHeight = viewport.height;
		previousBottom = bottom;
		const changed = commentChanged;
		commentChanged = false;
		// A pinch zoom (trackpad or touch) magnifies the page: the visual
		// viewport shrinks to the zoomed-in region while the layout stays put.
		// Following it would size the shell to that region and cut the page off
		// part-way down, so a pinched page keeps the full layout viewport.
		if ((viewport.scale ?? 1) > 1.01) {
			root.removeAttribute(KEYBOARD_ATTRIBUTE);
			root.style.setProperty(HEIGHT_PROPERTY, `${window.innerHeight}px`);
			root.style.setProperty(TOP_PROPERTY, "0px");
			root.style.setProperty(BOTTOM_PROPERTY, "0px");
			return;
		}
		const { height, offsetTop } = viewport;
		root.style.setProperty(HEIGHT_PROPERTY, `${height}px`);
		root.style.setProperty(TOP_PROPERTY, `${offsetTop}px`);
		// What the keyboard (or any other inset widget) covers at the bottom
		// edge: the layout viewport minus the visible rectangle above it.
		const inset = Math.max(0, window.innerHeight - offsetTop - height);
		root.style.setProperty(BOTTOM_PROPERTY, `${inset}px`);

		// iOS covers the page with the keyboard; Android shrinks the page. Both
		// leave less height than this width had before.
		if (window.innerWidth !== tallest.width || height > tallest.height)
			tallest = { width: window.innerWidth, height };
		root.toggleAttribute(
			KEYBOARD_ATTRIBUTE,
			window.matchMedia("(pointer: coarse)").matches &&
				tallest.height - height > KEYBOARD_MIN_HEIGHT,
		);

		const field = document.activeElement;
		if (
			field instanceof HTMLTextAreaElement &&
			field.form?.hasAttribute("data-comment-composer")
		) {
			if (shrinking || (changed && root.hasAttribute(KEYBOARD_ATTRIBUTE)))
				revealComment(field, viewport);
			return;
		}

		// Work keeps its layout height. Use its extra bottom padding when
		// the keyboard covers a field, without fighting subsequent scrolling.
		if (!shrinking || !inset) return;
		if (!field?.matches("textarea, input, [contenteditable=true]")) return;
		const page = field.closest(
			'.fd-work-shell [data-slot="page"]:not([data-full-height])',
		);
		if (!page) return;
		const bounds = field.getBoundingClientRect();
		const covered = bounds.bottom - (offsetTop + height);
		if (covered > 0 && bounds.height < height)
			page.scrollBy({ top: covered + 12, behavior: "instant" });
	};

	/*
	 * `resize` and `scroll` both fire once per animation frame while a keyboard
	 * animates in. Coalescing into a single rAF write keeps this off the
	 * synchronous layout path — style writes are the whole job, so there is
	 * nothing to gain from running three of them per frame.
	 */
	const schedule = () => {
		if (frame) return;
		frame = requestAnimationFrame(publish);
	};
	const scheduleComment = (event: Event) => {
		if (!(event.target instanceof HTMLTextAreaElement)) return;
		if (!event.target.form?.hasAttribute("data-comment-composer")) return;
		commentChanged = true;
		schedule();
	};

	publish();
	viewport.addEventListener("resize", schedule);
	viewport.addEventListener("scroll", schedule);
	document.addEventListener("focusin", scheduleComment);
	document.addEventListener("input", scheduleComment);

	return () => {
		if (frame) cancelAnimationFrame(frame);
		viewport.removeEventListener("resize", schedule);
		viewport.removeEventListener("scroll", schedule);
		document.removeEventListener("focusin", scheduleComment);
		document.removeEventListener("input", scheduleComment);
		root.style.removeProperty(HEIGHT_PROPERTY);
		root.style.removeProperty(TOP_PROPERTY);
		root.style.removeProperty(BOTTOM_PROPERTY);
		root.removeAttribute(KEYBOARD_ATTRIBUTE);
	};
}
