import {
	useEffect,
	useRef,
	type ContextType,
	type MouseEvent as ReactMouseEvent,
	type RefObject,
} from "react";
import type { DecisionAttentionContext } from "@/components/decision-attention-context";

export function useDecisionExposure({
	attention,
	section,
}: {
	attention: ContextType<typeof DecisionAttentionContext>;
	section: RefObject<HTMLElement | null>;
}) {
	const shownAt = useRef(performance.now());
	const exposureSent = useRef(false);
	const detailsOpened = useRef(false);
	useEffect(() => {
		if (!attention || exposureSent.current) return;
		const node = section.current;
		if (!node) return;
		const recordShown = () => {
			if (
				section.current !== node ||
				exposureSent.current ||
				document.visibilityState !== "visible"
			)
				return;
			exposureSent.current = true;
			shownAt.current = performance.now();
			attention({ action: "shown", signal: "shown", elapsedMs: 0 });
		};
		const report = () => {
			if (exposureSent.current || document.visibilityState !== "visible")
				return;
			const box = node.getBoundingClientRect();
			if (
				box.width <= 0 ||
				box.height <= 0 ||
				box.bottom <= 0 ||
				box.top >= window.innerHeight
			)
				return;
			recordShown();
		};
		// Use the browser's layout result rather than forcing another layout
		// while React mounts the next card.
		const observer =
			typeof IntersectionObserver === "undefined"
				? null
				: new IntersectionObserver(([entry]) => {
						if (entry && entry.intersectionRatio > 0) recordShown();
					});
		if (observer) observer.observe(node);
		else report();
		document.addEventListener("visibilitychange", report);
		return () => {
			observer?.disconnect();
			document.removeEventListener("visibilitychange", report);
		};
	}, [attention]);
	return {
		shownAt,
		detailsOpened,
		onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
			if (
				(event.target as HTMLElement).closest(
					"summary, [data-slot=collapsible-trigger]",
				)
			) {
				detailsOpened.current = true;
				attention?.({
					action: "details",
					signal: "opened_details",
					elapsedMs: 0,
				});
			}
		},
	};
}
