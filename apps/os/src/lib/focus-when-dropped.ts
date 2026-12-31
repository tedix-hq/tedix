/**
 * Moves focus to `target` if it lands on the body in the next second, as it
 * does when a change removes the control that was focused. A closing menu or
 * dialog lets go of focus some frames late, so this watches instead of
 * checking once. Returns a function that stops watching.
 */
export function focusWhenDropped(
	target: () => HTMLElement | null = () =>
		document.getElementById("os-main-content"),
): () => void {
	const until = performance.now() + 1000;
	let onBody = 0;
	let frame = 0;
	const watch = () => {
		onBody = document.activeElement === document.body ? onBody + 1 : 0;
		// Two frames, so a field that focuses itself goes first. A closing
		// dialog can refuse the focus, so keep trying until it holds.
		if (onBody > 1) target()?.focus({ preventScroll: true });
		if (performance.now() < until) frame = requestAnimationFrame(watch);
	};
	frame = requestAnimationFrame(watch);
	return () => cancelAnimationFrame(frame);
}
