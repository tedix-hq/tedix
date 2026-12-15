import { useEffect, useRef, useState } from "react";

const HIGHLIGHT_MS = 3000;

export function useHighlightedIds() {
	const [highlighted, setHighlighted] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (highlightTimer.current) clearTimeout(highlightTimer.current);
		},
		[],
	);
	const highlight = (ids: string[]) => {
		if (highlightTimer.current) clearTimeout(highlightTimer.current);
		setHighlighted(new Set(ids));
		highlightTimer.current = setTimeout(
			() => setHighlighted(new Set()),
			HIGHLIGHT_MS,
		);
	};
	return { highlighted, highlight };
}
