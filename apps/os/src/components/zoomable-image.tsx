import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Button } from "@/components/kumo/button";
import { germanCopy } from "@/shared/os-copy-de";

const ZOOM = 2.5;
/** A press that moves less than this many pixels is a click, not a pan. */
const DRAG_SLOP = 5;

type View = { scale: number; x: number; y: number };
const FIT: View = { scale: 1, x: 0, y: 0 };

/**
 * A picture that zooms where it is clicked or tapped and pans by dragging
 * while zoomed. Two fingers pinch the page as usual (`touch-action:
 * pinch-zoom` leaves one-finger drags to the picture). Escape zooms out first
 * and only then reaches a dialog around the picture.
 */
export function ZoomableImage({
	src,
	srcSet,
	sizes,
	alt,
}: {
	src: string;
	srcSet?: string;
	sizes?: string;
	alt: string;
}) {
	const frame = useRef<HTMLDivElement>(null);
	const [view, setView] = useState<View>(FIT);
	const zoomed = view.scale > 1;
	const drag = useRef<{
		id: number;
		startX: number;
		startY: number;
		from: View;
		moved: boolean;
	} | null>(null);
	const [dragging, setDragging] = useState(false);

	// A new picture starts fitted.
	useEffect(() => setView(FIT), [src]);

	useEffect(() => {
		if (!zoomed) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.stopPropagation();
			event.preventDefault();
			setView(FIT);
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [zoomed]);

	const clamp = (next: View): View => {
		const box = frame.current?.getBoundingClientRect();
		if (!box) return next;
		const limitX = (box.width * (next.scale - 1)) / 2;
		const limitY = (box.height * (next.scale - 1)) / 2;
		return {
			scale: next.scale,
			x: Math.max(-limitX, Math.min(limitX, next.x)),
			y: Math.max(-limitY, Math.min(limitY, next.y)),
		};
	};

	const toggle = (clientX: number | null, clientY: number | null) => {
		if (zoomed) return setView(FIT);
		const box = frame.current?.getBoundingClientRect();
		if (!box || clientX === null || clientY === null)
			return setView({ scale: ZOOM, x: 0, y: 0 });
		// Keep the clicked point under the pointer.
		const dx = clientX - (box.left + box.width / 2);
		const dy = clientY - (box.top + box.height / 2);
		setView(clamp({ scale: ZOOM, x: -dx * (ZOOM - 1), y: -dy * (ZOOM - 1) }));
	};

	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (event.pointerType === "mouse" && event.button !== 0) return;
		drag.current = {
			id: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			from: view,
			moved: false,
		};
		event.currentTarget.setPointerCapture?.(event.pointerId);
	};
	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		if (!current || current.id !== event.pointerId) return;
		const dx = event.clientX - current.startX;
		const dy = event.clientY - current.startY;
		if (!current.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
		current.moved = true;
		if (!zoomed) return;
		setDragging(true);
		setView(
			clamp({
				scale: current.from.scale,
				x: current.from.x + dx,
				y: current.from.y + dy,
			}),
		);
	};
	const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		if (!current || current.id !== event.pointerId) return;
		drag.current = null;
		setDragging(false);
		if (event.type === "pointerup" && !current.moved)
			toggle(event.clientX, event.clientY);
	};

	return (
		<div className="grid min-w-0 gap-2">
			<Button
				className="justify-self-end"
				size="sm"
				variant="outline"
				onClick={() => toggle(null, null)}
			>
				{zoomed
					? germanCopy("Zoom out", "Verkleinern")
					: germanCopy("Zoom in", "Vergrößern")}
			</Button>
			<div
				ref={frame}
				data-testid="zoomable-image"
				data-zoomed={zoomed || undefined}
				className="w-full select-none overflow-hidden rounded-lg"
				style={{
					touchAction: "pinch-zoom",
					cursor: zoomed ? (dragging ? "grabbing" : "zoom-out") : "zoom-in",
				}}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerEnd}
				onPointerCancel={onPointerEnd}
			>
				<img
					src={src}
					srcSet={srcSet}
					sizes={sizes}
					alt={alt}
					draggable={false}
					className="mx-auto block max-h-[75vh] w-full object-contain"
					style={{
						transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
						transition: dragging ? "none" : "transform 150ms ease-out",
					}}
				/>
			</div>
		</div>
	);
}
