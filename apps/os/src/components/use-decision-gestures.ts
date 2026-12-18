import {
	useRef,
	type ContextType,
	type Dispatch,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
	type RefObject,
	type SetStateAction,
	type TouchEvent as ReactTouchEvent,
} from "react";
import type { DecisionRailContext } from "@/components/decision-context-rail";
import type { useDecisionMotion } from "@/components/use-decision-motion";
import type { DecisionCardAction } from "@/components/decision-card-types";
import { shouldIgnorePageShortcut } from "@/lib/keyboard";

export function useDecisionGestures({
	section,
	motion,
	busy,
	confirmation,
	why,
	rail,
	allowEdits,
	editAction,
	setEditing,
	setWhyOpen,
	decideAction,
	actions,
	onNext,
	onPrevious,
	approve,
	reject,
	choose,
}: {
	section: RefObject<HTMLElement | null>;
	motion: ReturnType<typeof useDecisionMotion>;
	busy: boolean;
	confirmation: DecisionCardAction | null;
	why: ReactNode;
	rail: ContextType<typeof DecisionRailContext>;
	allowEdits: boolean;
	editAction?: DecisionCardAction;
	setEditing: Dispatch<SetStateAction<boolean>>;
	setWhyOpen: Dispatch<SetStateAction<boolean>>;
	decideAction?: DecisionCardAction;
	actions: readonly DecisionCardAction[];
	onNext?: () => void;
	onPrevious?: () => void;
	approve?: DecisionCardAction;
	reject?: DecisionCardAction;
	choose: (action: DecisionCardAction | undefined) => void;
}) {
	const touch = useRef<{ x: number; y: number } | null>(null);
	return {
		onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
			if (!busy && !confirmation && section.current?.closest(".fd-deck"))
				motion.start(event);
		},
		onPointerMove: motion.move,
		onPointerCancel: () => {
			touch.current = null;
			motion.reset();
		},
		onPointerLeave: motion.reset,
		onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
			const direction = motion.end(event);
			if (direction) {
				touch.current = null;
				if (!confirmation) choose(direction > 0 ? approve : reject);
			}
		},
		onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
			if (
				event.metaKey ||
				event.ctrlKey ||
				event.altKey ||
				confirmation ||
				(event.target instanceof Element &&
					event.target.closest("button, a, summary")) ||
				shouldIgnorePageShortcut(event.nativeEvent)
			)
				return;
			if (
				event.key.toLowerCase() === "e" &&
				allowEdits &&
				editAction &&
				!busy
			) {
				event.preventDefault();
				setEditing((value) => !value);
			}
			if (event.key === "?" && why) {
				event.preventDefault();
				if (rail) rail.openSection("shortcuts");
				else setWhyOpen((value) => !value);
			}
			if (["d", "l"].includes(event.key.toLowerCase())) {
				event.preventDefault();
				const action =
					event.key.toLowerCase() === "d"
						? decideAction
						: actions.find((action) => action.intent === "later");
				if (action) choose(action);
				else if (event.key.toLowerCase() === "l" && !busy) onNext?.();
			}
			if (event.key === "j" || event.key === "k") {
				event.preventDefault();
				(event.key === "j" ? onNext : onPrevious)?.();
			}
			// Arrows only page; the deck pages when this card has no handler.
			if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
				const page = event.key === "ArrowRight" ? onNext : onPrevious;
				if (page) {
					event.preventDefault();
					page();
				}
			}
			if (event.key === "Enter" || event.key.toLowerCase() === "y") {
				event.preventDefault();
				choose(approve);
			}
			if (event.key.toLowerCase() === "n") {
				event.preventDefault();
				choose(reject);
			}
		},
		onTouchStart: (event: ReactTouchEvent<HTMLElement>) => {
			if (
				(event.target as HTMLElement).closest(
					"input, textarea, button, a, summary",
				)
			)
				return;
			const point = event.touches[0];
			if (point) touch.current = { x: point.clientX, y: point.clientY };
		},
		onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => {
			const start = touch.current;
			touch.current = null;
			const end = event.changedTouches[0];
			if (!start || !end || confirmation) return;
			const dx = end.clientX - start.x;
			const dy = end.clientY - start.y;
			if (Math.abs(dx) >= 90 && Math.abs(dx) > Math.abs(dy) * 2)
				choose(dx > 0 ? approve : reject);
		},
	};
}
