import { useEffect, useRef, useState } from "react";

/**
 * Marks the end of a scrolling list. While it is on screen, `onReach` runs
 * after each render, so a page that added no row the reader can see is followed
 * by the next. `onReach` must do nothing while it is already loading.
 */
export function EndOfList({ onReach }: { onReach: (() => void) | null }) {
	const mark = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		if (!mark.current || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) =>
			setVisible(entries.some((entry) => entry.isIntersecting)),
		);
		observer.observe(mark.current);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		if (visible) onReach?.();
	});
	return (
		<div aria-hidden className="h-px" data-slot="end-of-list" ref={mark} />
	);
}
