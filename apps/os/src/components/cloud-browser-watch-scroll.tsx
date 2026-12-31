import { useEffect, useRef } from "react";

const LARGEST_SCROLL = 10_000;
const LINE_PX = 40;

/**
 * A page the person only watches takes no input, so this layer over it turns
 * their wheel, swipe and keys into scrolling. It passes on nothing else.
 */
export function CloudBrowserWatchScroll({
	scroll,
}: {
	scroll: (deltaY: number) => Promise<unknown>;
}) {
	const layer = useRef<HTMLDivElement>(null);
	const latest = useRef(scroll);
	latest.current = scroll;
	useEffect(() => {
		const area = layer.current;
		if (!area) return;
		let waiting = 0;
		let sending = false;
		let ended = false;
		let touchY = 0;
		/** One request at a time; what is scrolled meanwhile goes in the next. */
		async function add(deltaY: number) {
			waiting += deltaY;
			if (sending) return;
			sending = true;
			while (!ended && Math.round(waiting)) {
				const next = Math.max(
					-LARGEST_SCROLL,
					Math.min(LARGEST_SCROLL, Math.round(waiting)),
				);
				waiting = 0;
				await latest.current(next).catch(() => undefined);
			}
			sending = false;
		}
		const onWheel = (event: WheelEvent) => {
			if (event.ctrlKey) return;
			event.preventDefault();
			const unit =
				event.deltaMode === WheelEvent.DOM_DELTA_LINE
					? LINE_PX
					: event.deltaMode === WheelEvent.DOM_DELTA_PAGE
						? area.clientHeight
						: 1;
			void add(event.deltaY * unit);
		};
		const onTouchStart = (event: TouchEvent) => {
			touchY = event.touches[0]?.clientY ?? 0;
		};
		const onTouchMove = (event: TouchEvent) => {
			const y = event.touches[0]?.clientY;
			if (y === undefined || event.touches.length > 1) return;
			event.preventDefault();
			void add(touchY - y);
			touchY = y;
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			const page = area.clientHeight * 0.8;
			const deltaY = {
				ArrowDown: LINE_PX,
				ArrowUp: -LINE_PX,
				PageDown: page,
				PageUp: -page,
				" ": event.shiftKey ? -page : page,
				End: LARGEST_SCROLL,
				Home: -LARGEST_SCROLL,
			}[event.key];
			if (deltaY === undefined) return;
			event.preventDefault();
			void add(deltaY);
		};
		// React listens to these passively, so the chat would scroll as well.
		area.addEventListener("wheel", onWheel, { passive: false });
		area.addEventListener("touchstart", onTouchStart, { passive: true });
		area.addEventListener("touchmove", onTouchMove, { passive: false });
		area.addEventListener("keydown", onKeyDown);
		return () => {
			ended = true;
			area.removeEventListener("wheel", onWheel);
			area.removeEventListener("touchstart", onTouchStart);
			area.removeEventListener("touchmove", onTouchMove);
			area.removeEventListener("keydown", onKeyDown);
		};
	}, []);
	return (
		<div
			ref={layer}
			role="group"
			aria-label="Shown page. Scroll with the arrow keys."
			tabIndex={0}
			className="absolute inset-0"
		/>
	);
}
