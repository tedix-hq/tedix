import { useEffect, useEffectEvent, useState } from "react";
import { isImeComposingKey } from "@tedix/chat-transport/composer-semantics";
import { hasOpenShortcutOverlay, usesAppleKeyboard } from "@/lib/keyboard";

export function useChatNavigationShortcuts({
	enabled,
	renaming,
	ids,
	activeId,
	onSelect,
}: {
	enabled: boolean;
	renaming: boolean;
	ids: readonly string[];
	activeId: string | null;
	onSelect: (id: string) => void;
}) {
	const desktop = document.documentElement.dataset.desktopApp !== undefined;
	const modifier = usesAppleKeyboard() ? "Meta" : "Control";
	const [showNumbers, setShowNumbers] = useState(false);
	const navigate = useEffectEvent((event: KeyboardEvent) => {
		if (renaming || event.defaultPrevented || isImeComposingKey(event)) return;
		const numbered =
			desktop &&
			event.getModifierState(modifier) &&
			event.metaKey !== event.ctrlKey &&
			!event.altKey &&
			!event.shiftKey;
		const adjacent =
			event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey;
		let target: string | undefined;
		if (numbered && /^[1-9]$/.test(event.key)) {
			target = ids[Number(event.key) - 1];
		} else if (
			adjacent &&
			(event.key === "ArrowUp" || event.key === "ArrowDown")
		) {
			const step = event.key === "ArrowDown" ? 1 : -1;
			const current = activeId === null ? -1 : ids.indexOf(activeId);
			const next =
				current < 0 ? (step === 1 ? 0 : ids.length - 1) : current + step;
			target = ids[next];
		}
		if (!target || hasOpenShortcutOverlay()) return;
		event.preventDefault();
		if (!event.repeat && target !== activeId) onSelect(target);
	});
	useEffect(() => {
		if (!enabled) return;
		const down = (event: KeyboardEvent) => {
			if (desktop && event.key === modifier) setShowNumbers(true);
			navigate(event);
		};
		const clear = () => setShowNumbers(false);
		const up = (event: KeyboardEvent) => {
			if (!event.getModifierState(modifier) || event.key === modifier) clear();
		};
		window.addEventListener("keydown", down);
		if (desktop) {
			window.addEventListener("keyup", up);
			window.addEventListener("blur", clear);
		}
		return () => {
			window.removeEventListener("keydown", down);
			window.removeEventListener("keyup", up);
			window.removeEventListener("blur", clear);
		};
	}, [desktop, enabled, modifier]);
	return enabled && desktop && showNumbers && !renaming;
}
