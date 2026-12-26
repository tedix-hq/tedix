import { useEffect, useRef } from "react";

/**
 * Marks the end of a scrolling list. While it is on screen, `onReach` runs
 * after each render, so a page that added no row the reader can see is followed
 * by the next. `onReach` must do nothing while it is already loading.
 */
export function EndOfList({ onReach }: { onReach: (() => void) | null }) {
	const mark = useRef<HTMLDivElement>(null);
	// Observed afresh after each render: a remembered "on screen" from before
	// the rows arrived would load a page nobody scrolled to.
	useEffect(() => {
		if (
			!onReach ||
			!mark.current ||
			typeof IntersectionObserver === "undefined"
		)
			return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.at(-1)?.isIntersecting) onReach();
		});
		observer.observe(mark.current);
		return () => observer.disconnect();
	});
	return (
		<div aria-hidden className="h-px" data-slot="end-of-list" ref={mark} />
	);
}
