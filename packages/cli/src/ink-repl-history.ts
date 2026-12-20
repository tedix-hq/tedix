import { useCallback, useRef, useState } from "react";
import { loadReplHistory } from "./repl-history";

/**
 * Command history (↑/↓ recall). historyIdx === -1 means "editing a fresh
 * line"; draftRef preserves that in-progress line while browsing history.
 * Seeded once from the persistent history file so recall survives restarts.
 */
export function useReplHistory() {
	const historyLoadedRef = useRef(false);
	const historyRef = useRef<string[]>([]);
	if (!historyLoadedRef.current) {
		historyLoadedRef.current = true;
		historyRef.current = loadReplHistory();
	}
	const draftRef = useRef("");
	const [historyIdx, setHistoryIdx] = useState(-1);
	// Ctrl-R retains the original query while repeated presses walk backward
	// through matches. Any ordinary edit or arrow-history navigation resets it.
	const reverseSearchQueryRef = useRef<string | null>(null);
	const reverseSearchBeforeRef = useRef<number | null>(null);
	const [reverseSearchStatus, setReverseSearchStatus] = useState<string | null>(
		null,
	);
	const resetReverseSearch = useCallback(() => {
		reverseSearchQueryRef.current = null;
		reverseSearchBeforeRef.current = null;
		setReverseSearchStatus(null);
	}, []);
	return {
		draftRef,
		historyIdx,
		historyRef,
		resetReverseSearch,
		reverseSearchBeforeRef,
		reverseSearchQueryRef,
		reverseSearchStatus,
		setHistoryIdx,
		setReverseSearchStatus,
	};
}

export type ReplHistory = ReturnType<typeof useReplHistory>;
