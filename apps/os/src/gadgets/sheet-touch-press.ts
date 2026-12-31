/** Holding a finger down longer than this is a long press, not a tap. */
const TAP_LIMIT = 500;

/**
 * Presses a toolbar button when the finger lifts instead of waiting for the
 * browser's click. For a moment after any quick swipe, Chromium spends the
 * next tap anywhere on stopping the glide: the page gets the touch but no
 * click, so the button would do nothing. A click that does follow the same
 * touch is dropped, so one tap always counts once.
 */
export function bindTouchPresses(bar: HTMLElement): () => void {
	const listening = new AbortController();
	const options = { capture: true, signal: listening.signal };
	let press: { button: HTMLButtonElement; id: number; at: number } | undefined;
	let pressed = false;

	window.addEventListener(
		"pointerdown",
		(event) => {
			press = undefined;
			pressed = false;
			if (event.pointerType !== "touch" || !event.isPrimary) return;
			const button = (event.target as Element).closest?.("button");
			if (button && bar.contains(button))
				press = { button, id: event.pointerId, at: event.timeStamp };
		},
		options,
	);
	window.addEventListener("pointercancel", () => (press = undefined), options);
	window.addEventListener(
		"pointerup",
		(event) => {
			const tap = press;
			press = undefined;
			if (!tap || event.pointerId !== tap.id || tap.button.disabled) return;
			if (event.timeStamp - tap.at > TAP_LIMIT) return;
			const box = tap.button.getBoundingClientRect();
			if (
				event.clientX < box.left ||
				event.clientX > box.right ||
				event.clientY < box.top ||
				event.clientY > box.bottom
			)
				return;
			pressed = true;
			// Open menus close on mousedown, so send one as a real tap would.
			tap.button.dispatchEvent(
				new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
			);
			tap.button.click();
		},
		options,
	);
	// On window, so these run before a menu sees a press outside itself.
	for (const type of ["mousedown", "mouseup", "click"] as const)
		window.addEventListener(
			type,
			(event) => {
				// A click from the keyboard has no count.
				if (!pressed || !event.isTrusted || event.detail === 0) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				if (type === "click") pressed = false;
			},
			options,
		);
	return () => listening.abort();
}
