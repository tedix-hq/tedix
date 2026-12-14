/**
 * Keyboard handling for the ink REPL screen: command history with Ctrl-R
 * reverse search, and the outer useInput handler that routes keys to the
 * active interaction (detail views, decision prompts, /sessions picker,
 * typeahead menu, composer shortcuts and history recall).
 */

import { useInput } from "ink";
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
	useRef,
	useState,
} from "react";
import { replaceMentionCompletion } from "./composer";
import type {
	ApprovalPromptState,
	QuestionPromptState,
	ReplController,
	ReplRenderState,
	SessionPickerState,
} from "./ink-repl-types";
import type { ModalInteraction } from "./ink-repl-modals";
import type { SlashMenuState } from "./ink-repl-slash-menu";
import type { MessageQueue } from "./message-queue";
import { findPreviousHistoryMatch, loadReplHistory } from "./repl-history";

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

export interface ReplKeyboardContext {
	approvalPrompt: ApprovalPromptState | null;
	clearAndBanner: string;
	contentRowsRef: RefObject<number>;
	continuationRef: RefObject<string[]>;
	controller: ReplController;
	history: ReplHistory;
	inputValue: string;
	inputValueRef: RefObject<string>;
	liveHeight: number;
	liveRows: number;
	menu: SlashMenuState;
	modal: ModalInteraction;
	nextId: () => string;
	pickerVisibleRows: number;
	questionPrompt: QuestionPromptState | null;
	queueRef: RefObject<MessageQueue>;
	refreshQueue: () => void;
	sessionPicker: SessionPickerState | null;
	setExitPending: Dispatch<SetStateAction<boolean>>;
	setInputValue: Dispatch<SetStateAction<string>>;
	setLiveOffset: Dispatch<SetStateAction<number>>;
	setRenderState: Dispatch<SetStateAction<ReplRenderState>>;
	writeStdout: (data: string) => void;
}

/** Keyboard handling: escape → menu nav → exit/clear → history. */
export function useReplKeyboard(ctx: ReplKeyboardContext) {
	const {
		approvalPrompt,
		clearAndBanner,
		contentRowsRef,
		continuationRef,
		controller,
		history: {
			draftRef,
			historyIdx,
			historyRef,
			resetReverseSearch,
			reverseSearchBeforeRef,
			reverseSearchQueryRef,
			setHistoryIdx,
			setReverseSearchStatus,
		},
		inputValue,
		inputValueRef,
		liveHeight,
		liveRows,
		menu: {
			dismissNextMenuRef,
			menuItems,
			menuKind,
			menuOpen,
			menuSelIdx,
			setMenuDismissed,
			setMenuSel,
		},
		modal: {
			approvalSelRef,
			changeInteraction,
			currentOwner,
			questionEntrySubmitBlockedRef,
			questionSelRef,
			sessionPickerSelRef,
			setApprovalSel,
			setQuestionSel,
			setSessionPickerSel,
		},
		nextId,
		pickerVisibleRows,
		questionPrompt,
		queueRef,
		refreshQueue,
		sessionPicker,
		setExitPending,
		setInputValue,
		setLiveOffset,
		setRenderState,
		writeStdout,
	} = ctx;
	useInput((input, key) => {
		const activeOwner = currentOwner();
		if (activeOwner === "decision_detail" || activeOwner === "queue_detail") {
			if (key.escape) changeInteraction({ type: "back" });
			else if (key.ctrl && input === "o" && activeOwner === "decision_detail")
				changeInteraction({ type: "inspect_decision" });
			else if (key.ctrl && input === "q" && activeOwner === "queue_detail")
				changeInteraction({ type: "inspect_queue", entries: [] });
			return;
		}
		if (key.ctrl && input === "o" && (questionPrompt || approvalPrompt)) {
			changeInteraction({ type: "inspect_decision" });
			return;
		}
		if (key.ctrl && input === "q" && activeOwner === "composer") {
			changeInteraction({
				type: "inspect_queue",
				entries: queueRef.current.list(),
			});
			return;
		}
		if (activeOwner === "question_editor") {
			if (key.escape) changeInteraction({ type: "back" });
			// Every editing key, including arrows, digits and Enter, belongs to TextInput.
			return;
		}
		if (activeOwner === "question_choices" && questionPrompt) {
			if (questionPrompt.resolving) return;
			const count = questionPrompt.options.length + 1;
			const freeTextIndex = count - 1;
			if (key.escape) {
				controller.dismissQuestion();
			} else if (key.upArrow) {
				const next = (questionSelRef.current - 1 + count) % count;
				questionSelRef.current = next;
				setQuestionSel(next);
				if (next === freeTextIndex)
					changeInteraction({ type: "edit_question" });
			} else if (key.downArrow) {
				const next = (questionSelRef.current + 1) % count;
				questionSelRef.current = next;
				setQuestionSel(next);
				if (next === freeTextIndex)
					changeInteraction({ type: "edit_question" });
			} else if (questionSelRef.current === freeTextIndex && key.return) {
				// Selecting the editor consumes Enter, even if its mounted handler sees
				// the same event later in this input burst.
				questionEntrySubmitBlockedRef.current = true;
				queueMicrotask(() => {
					questionEntrySubmitBlockedRef.current = false;
				});
				changeInteraction({ type: "edit_question" });
			} else if (
				questionSelRef.current < questionPrompt.options.length &&
				key.return
			) {
				const selected = questionPrompt.options[questionSelRef.current];
				if (selected) void controller.respondQuestion(selected.value);
			} else if (
				!key.ctrl &&
				/^[1-9]$/.test(input) &&
				Number(input) <= questionPrompt.options.length &&
				questionSelRef.current !== freeTextIndex
			) {
				const selected = questionPrompt.options[Number(input) - 1];
				if (selected) void controller.respondQuestion(selected.value);
			}
			return;
		}

		// Approval is a true modal interaction. Ordinary prose (including the word
		// "approved") cannot leak through as a new Home turn while consent is due.
		if (activeOwner === "approval" && approvalPrompt) {
			if (approvalPrompt.resolving) return;
			const count = 3;
			if (key.escape) {
				controller.dismissApproval();
			} else if (key.upArrow) {
				const next = (approvalSelRef.current - 1 + count) % count;
				approvalSelRef.current = next;
				setApprovalSel(next);
			} else if (key.downArrow) {
				const next = (approvalSelRef.current + 1) % count;
				approvalSelRef.current = next;
				setApprovalSel(next);
			} else if (key.return) {
				if (approvalSelRef.current === 0)
					void controller.respondApproval("approve", false);
				if (approvalSelRef.current === 1)
					void controller.respondApproval("approve", true);
				if (approvalSelRef.current === 2)
					void controller.respondApproval("reject", false);
			}
			return;
		}

		// /sessions is modal: while the picker is open, the composer is absent and
		// every key belongs here. Enter must never leak into an empty message submit,
		// and Up/Down must never leak into command-history navigation.
		if (activeOwner === "sessions" && sessionPicker) {
			const count = sessionPicker.items.length;
			if (key.escape) {
				controller.dismissSessionPicker();
			} else if (key.upArrow && count > 0) {
				const next = (sessionPickerSelRef.current - 1 + count) % count;
				sessionPickerSelRef.current = next;
				setSessionPickerSel(next);
			} else if (key.downArrow && count > 0) {
				const next = (sessionPickerSelRef.current + 1) % count;
				sessionPickerSelRef.current = next;
				setSessionPickerSel(next);
			} else if ((key.pageUp || key.pageDown) && count > 0) {
				const next = Math.max(
					0,
					Math.min(
						count - 1,
						sessionPickerSelRef.current +
							(key.pageDown ? pickerVisibleRows : -pickerVisibleRows),
					),
				);
				sessionPickerSelRef.current = next;
				setSessionPickerSel(next);
			} else if (key.return) {
				const selected = sessionPicker.items[sessionPickerSelRef.current];
				if (selected) void controller.selectSession(selected.id);
			}
			return;
		}

		if (key.pageUp || key.pageDown) {
			setLiveOffset((previous) =>
				Math.max(
					0,
					Math.min(
						Math.max(0, liveHeight - liveRows),
						previous +
							(key.pageDown ? Math.max(1, liveRows) : -Math.max(1, liveRows)),
					),
				),
			);
			return;
		}

		// Esc: most-locally-relevant action wins. Closing an open menu beats
		// interrupting a run beats doing nothing.
		if (key.escape) {
			if (menuOpen) {
				// Close the menu view without touching the typed input —
				// structurally mirrors what Tab does (dismiss the menu) but
				// inserts no completion.
				setMenuDismissed(true);
				setMenuSel(0);
			} else if (controller.foregroundRun()) {
				const queued = queueRef.current.takeNext();
				if (queued) {
					refreshQueue();
					setRenderState((previous) => ({
						...previous,
						transcript: [
							...previous.transcript,
							{
								id: nextId(),
								speaker: "you",
								lines: [`${queued}  [steered]`],
							},
						],
					}));
					void controller.steerForeground(queued).then((sent) => {
						if (!sent) {
							queueRef.current.restoreNext(queued);
							refreshQueue();
						}
					});
				} else if (queueRef.current.armCancel()) {
					refreshQueue();
				} else {
					queueRef.current.disarmCancel();
					refreshQueue();
					void controller.interruptForeground();
				}
			}
			return;
		}
		// Slash-command menu navigation takes priority over history while open.
		if (menuOpen && contentRowsRef.current <= 1 && key.upArrow) {
			setMenuSel(Math.max(0, menuSelIdx - 1));
			return;
		}
		if (menuOpen && contentRowsRef.current <= 1 && key.downArrow) {
			setMenuSel(Math.min(menuItems.length - 1, menuSelIdx + 1));
			return;
		}
		if (menuOpen && key.tab) {
			const sel = menuItems[menuSelIdx];
			if (sel) {
				if (menuKind === "mention" && !sel.value.endsWith("/")) {
					dismissNextMenuRef.current = true;
				}
				setInputValue(
					menuKind === "slash"
						? `/${sel.value} `
						: replaceMentionCompletion(inputValue, sel.value),
				);
				setMenuSel(0);
			}
			return;
		}
		if (key.ctrl && input === "g") {
			controller.cycleActivityMode();
			return;
		}
		if (key.ctrl && input === "c") {
			// Ctrl-C in idle REPL: clear input if non-empty, otherwise exit
			if (inputValue.length > 0) {
				setInputValue("");
				continuationRef.current = [];
				resetReverseSearch();
			} else {
				setExitPending(true);
			}
		} else if (key.ctrl && input === "d") {
			// Ctrl-D quits when the line is empty (as the banner advertises).
			if (inputValue.length === 0) setExitPending(true);
		} else if (key.ctrl && input === "l") {
			// Clear + banner are one Ink-owned write so write() restores the dynamic
			// composer exactly once after the new static canvas.
			writeStdout(clearAndBanner);
			resetReverseSearch();
		} else if (key.ctrl && input === "r") {
			const query = reverseSearchQueryRef.current ?? inputValue;
			const before =
				reverseSearchBeforeRef.current ?? historyRef.current.length;
			const match = findPreviousHistoryMatch(historyRef.current, query, before);
			reverseSearchQueryRef.current = query;
			if (match) {
				reverseSearchBeforeRef.current = match.index;
				setInputValue(match.value);
				setReverseSearchStatus(
					`Ctrl-R · ${query || "history"} · match ${match.index + 1}/${historyRef.current.length}`,
				);
			} else {
				setReverseSearchStatus(
					`Ctrl-R · no earlier match for ${query ? `“${query}”` : "history"}`,
				);
			}
		} else if (
			key.upArrow &&
			!inputValueRef.current.includes("\n") &&
			contentRowsRef.current <= 1
		) {
			resetReverseSearch();
			// Recall older history; stash the in-progress draft on the first ↑.
			const h = historyRef.current;
			if (h.length === 0) return;
			const idx =
				historyIdx === -1 ? h.length - 1 : Math.max(0, historyIdx - 1);
			if (historyIdx === -1) draftRef.current = inputValue;
			setHistoryIdx(idx);
			setInputValue(h[idx] ?? "");
		} else if (
			key.downArrow &&
			!inputValueRef.current.includes("\n") &&
			contentRowsRef.current <= 1
		) {
			resetReverseSearch();
			// Walk toward newer history; past the newest entry, restore the draft.
			if (historyIdx === -1) return;
			const h = historyRef.current;
			const next = historyIdx + 1;
			if (next >= h.length) {
				setHistoryIdx(-1);
				setInputValue(draftRef.current);
			} else {
				setHistoryIdx(next);
				setInputValue(h[next] ?? "");
			}
		}
	});
}
