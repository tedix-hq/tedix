import {
	type PointerEvent,
	type RefObject,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	dragPlayer,
	type PlayerBox,
	type PlayerDrag,
	playerFrame,
} from "./browser-player-layout";

/** Where a floating player lies in its area, and how a drag moves or resizes it. */
export function useFloatingPlayer(
	area: RefObject<HTMLElement | null>,
	{
		saved,
		save,
		enabled = true,
		startAtTop = false,
	}: {
		saved: PlayerBox | null;
		save: (box: PlayerBox) => void;
		enabled?: boolean;
		/** Starts in the top corner, away from the newest messages. */
		startAtTop?: boolean;
	},
) {
	const gesture = useRef<PlayerDrag | null>(null);
	const [container, setContainer] = useState({ width: 0, height: 0 });
	useLayoutEffect(() => {
		const node = area.current!;
		const measure = () =>
			setContainer({ width: node.clientWidth, height: node.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [area]);
	const frame = playerFrame(container, saved, startAtTop);
	return {
		frame,
		/** The area has been measured. */
		ready: container.width > 0 && container.height > 0,
		start(event: PointerEvent, corner: PlayerDrag["corner"]) {
			if (!enabled || event.button !== 0 || !event.isPrimary) return;
			event.currentTarget.setPointerCapture(event.pointerId);
			gesture.current = {
				origin: frame,
				corner,
				id: event.pointerId,
				x: event.clientX,
				y: event.clientY,
			};
		},
		gestures: {
			onPointerMove(event: PointerEvent) {
				const drag = gesture.current;
				if (!drag || drag.id !== event.pointerId || !(event.buttons & 1))
					return;
				save(
					dragPlayer(
						container,
						drag,
						event.clientX - drag.x,
						event.clientY - drag.y,
					),
				);
			},
			onLostPointerCapture() {
				gesture.current = null;
			},
		},
	};
}
