import { isTypingEvent } from "@/lib/keyboard";
import {
	type KeyboardEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { type Verdict } from "@tedix/api-contract/utils/card-review";

const SWIPE_THRESHOLD = 96;

export function useCardReviewGestures({
	browsing,
	setBrowsing,
	hasCards,
	page,
	decide,
	actionLabel,
	snooze,
	skip,
	undoLast,
	allChips,
	toggleChip,
}: {
	browsing: boolean;
	setBrowsing: (browsing: boolean) => void;
	hasCards: boolean;
	page: (step: 1 | -1) => void;
	decide: (verdict: Verdict["kind"]) => void;
	actionLabel: string | null;
	snooze: () => void;
	skip: () => void;
	undoLast: () => void;
	allChips: readonly string[];
	toggleChip: (chip: string) => void;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		rootRef.current?.focus({ preventScroll: true });
	}, []);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (
			event.defaultPrevented ||
			event.metaKey ||
			event.ctrlKey ||
			event.altKey
		)
			return;
		if (isTypingEvent(event.nativeEvent)) {
			if (event.key === "Escape") rootRef.current?.focus();
			return;
		}
		const key = event.key.toLowerCase();
		if (browsing) {
			if (key === "w" || event.key === "Escape") {
				setBrowsing(false);
				event.preventDefault();
			}
			return;
		}
		if (key === "w" && hasCards) {
			setBrowsing(true);
			event.preventDefault();
			return;
		}
		const digit = Number.parseInt(key, 10);
		if (key === "arrowright") page(1);
		else if (key === "arrowleft") page(-1);
		else if (key === "u") void decide("useful");
		else if (key === "n") void decide("not_useful");
		else if (key === "d" && actionLabel !== null) void decide("do_it");
		else if (key === "s") snooze();
		else if (key === "k") skip();
		else if (key === "z") void undoLast();
		else if (digit >= 1 && digit <= allChips.length)
			toggleChip(allChips[digit - 1]!);
		else return;
		event.preventDefault();
	};

	return { rootRef, onKeyDown };
}

export function useCardReviewSwipe(
	disabled: boolean,
	onSwipe: (direction: "left" | "right") => void,
) {
	const [dx, setDx] = useState(0);
	const start = useRef<{ x: number; y: number; id: number } | null>(null);
	const horizontal = useRef(false);

	const onPointerDown = (event: PointerEvent<HTMLElement>) => {
		if (disabled || event.button !== 0) return;
		if ((event.target as HTMLElement).closest("a,button,input,textarea"))
			return;
		start.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
		horizontal.current = false;
	};
	const onPointerMove = (event: PointerEvent<HTMLElement>) => {
		const origin = start.current;
		if (!origin || origin.id !== event.pointerId) return;
		const moveX = event.clientX - origin.x;
		const moveY = event.clientY - origin.y;
		if (!horizontal.current) {
			if (Math.abs(moveX) < 8) return;
			if (Math.abs(moveY) > Math.abs(moveX)) {
				start.current = null;
				return;
			}
			horizontal.current = true;
			event.currentTarget.setPointerCapture(event.pointerId);
		}
		setDx(moveX);
	};
	const finish = () => {
		const moved = dx;
		start.current = null;
		horizontal.current = false;
		if (moved > SWIPE_THRESHOLD) onSwipe("right");
		else if (moved < -SWIPE_THRESHOLD) onSwipe("left");
		setDx(0);
	};

	const onPointerCancel = () => {
		start.current = null;
		setDx(0);
	};
	const intent = dx > 24 ? "useful" : dx < -24 ? "not" : null;
	const strength = Math.min(1, Math.abs(dx) / SWIPE_THRESHOLD);

	return {
		dx,
		intent,
		strength,
		onPointerDown,
		onPointerMove,
		finish,
		onPointerCancel,
	};
}
