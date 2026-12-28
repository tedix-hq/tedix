import { type RefObject, useEffect, useState } from "react";

/**
 * True from the first time the element is on screen, so reads a person cannot
 * see yet wait for them to scroll there. Without IntersectionObserver
 * everything counts as seen.
 */
export function useSeen(
	ref: RefObject<Element | null>,
	rootMargin?: string,
): boolean {
	const [seen, setSeen] = useState(
		() => typeof IntersectionObserver === "undefined",
	);
	useEffect(() => {
		const node = ref.current;
		if (seen || !node) return;
		const views = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
			},
			{ rootMargin },
		);
		views.observe(node);
		return () => views.disconnect();
	}, [ref, rootMargin, seen]);
	return seen;
}
