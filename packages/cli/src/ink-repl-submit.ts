/**
 * Composer submission for the ink REPL screen: menu-aware Enter, backslash
 * continuation, /parallel, history recording, the bounded follow-up queue and
 * dispatch through the ReplController.
 */

import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
	useEffect,
} from "react";
import type { ReplHistory } from "./ink-repl-keyboard";
import type { SlashMenuState } from "./ink-repl-slash-menu";
import type {
	ApprovalPromptState,
	QuestionPromptState,
	ReplController,
	ReplRenderState,
	TranscriptItem,
} from "./ink-repl-types";
import type { RunState } from "./live-panel-types";
import type { MessageQueue } from "./message-queue";
import { appendReplHistory } from "./repl-history";
import type { InteractionMode, KeyboardOwner } from "./tui-interaction";

export interface ReplSubmitContext {
	approvalPrompt: ApprovalPromptState | null;
	continuationRef: RefObject<string[]>;
	controller: ReplController;
	currentOwner: () => KeyboardOwner;
	history: ReplHistory;
	interactionMode: InteractionMode;
	menu: SlashMenuState;
	nextId: () => string;
	panelStates: RunState[];
	questionPrompt: QuestionPromptState | null;
	queueRef: RefObject<MessageQueue>;
	refreshQueue: () => void;
	setExitPending: Dispatch<SetStateAction<boolean>>;
	setInputValue: Dispatch<SetStateAction<string>>;
	setPrompt: Dispatch<SetStateAction<string>>;
	setRenderState: Dispatch<SetStateAction<ReplRenderState>>;
	submittingRef: RefObject<boolean>;
	thinkingSince: number | null;
}

export function useReplSubmit(ctx: ReplSubmitContext) {
	const {
		approvalPrompt,
		continuationRef,
		controller,
		currentOwner,
		history: { draftRef, historyRef, resetReverseSearch, setHistoryIdx },
		interactionMode,
		menu: {
			menuItems,
			menuKind,
			menuOpen,
			menuPartial,
			menuSelIdx,
			setMenuSel,
		},
		nextId,
		panelStates,
		questionPrompt,
		queueRef,
		refreshQueue,
		setExitPending,
		setInputValue,
		setPrompt,
		setRenderState,
		submittingRef,
		thinkingSince,
	} = ctx;

	const handleSubmit = useCallback(
		async (
			value: string,
			options: { bypassQueue?: boolean; origin?: "queued" | "parallel" } = {},
		) => {
			if (submittingRef.current || currentOwner() !== "composer") return;
			resetReverseSearch();
			// Menu-aware Enter: with the slash menu open and a PARTIAL command typed
			// ("/" or "/se"), Enter executes the highlighted item instead of
			// submitting the raw prefix (which would only produce "Unknown
			// command"). An exactly-typed command submits as typed, args intact.
			let submitted = value;
			if (menuKind === "slash" && menuOpen && menuPartial !== null) {
				const sel = menuItems[menuSelIdx];
				const exact = menuItems.some((c) => c.value === menuPartial);
				if (sel && !exact) {
					submitted = `/${sel.value}`;
				}
			}
			const trimmed = submitted.trim();
			setInputValue("");
			setMenuSel(0);

			// Handle backslash continuation
			if (trimmed.endsWith("\\")) {
				continuationRef.current.push(trimmed.slice(0, -1));
				return;
			}

			// Compose multiline if there was a continuation
			let line: string;
			if (continuationRef.current.length > 0) {
				continuationRef.current.push(trimmed);
				line = continuationRef.current.join("\n");
				continuationRef.current = [];
			} else {
				line = trimmed;
			}

			if (!line) return;
			let dispatchLine = line;
			let origin = options.origin;
			if (line === "/parallel" || line.startsWith("/parallel ")) {
				const parallelMessage = line.slice("/parallel".length).trim();
				if (!parallelMessage) {
					setRenderState((previous) => ({
						...previous,
						transcript: [
							...previous.transcript,
							{
								id: nextId(),
								speaker: "output",
								lines: ["Usage: /parallel <message>"],
							},
						],
					}));
					return;
				}
				dispatchLine = parallelMessage;
				origin = "parallel";
			}

			// Queued follow-ups were already recorded when first submitted.
			if (options.origin !== "queued") {
				const hist = historyRef.current;
				if (hist[hist.length - 1] !== line) {
					hist.push(line);
					appendReplHistory(line);
				}
				setHistoryIdx(-1);
				draftRef.current = "";
			}

			// A second ordinary message is a follow-up, not an accidental sibling
			// Home run. Keep it visible in a bounded queue; /parallel is the explicit
			// escape hatch when the operator really wants concurrent inference.
			if (
				!options.bypassQueue &&
				origin !== "parallel" &&
				!dispatchLine.startsWith("/") &&
				controller.foregroundRun()
			) {
				if (!queueRef.current.enqueue(dispatchLine)) {
					setInputValue(dispatchLine);
				}
				refreshQueue();
				return;
			}

			// Echo conversational input into scrollback. Slash commands are controls:
			// their result is the useful transcript item, and echoing the command first
			// forces an avoidable second composer relocation around every operation.
			if (!dispatchLine.startsWith("/")) {
				setRenderState((previous) => ({
					...previous,
					transcript: [
						...previous.transcript,
						{
							id: nextId(),
							speaker: "you",
							lines: dispatchLine
								.split("\n")
								.map((part, index) =>
									index === 0 && origin ? `${part}  [${origin}]` : part,
								),
						},
					],
				}));
			}

			submittingRef.current = true;
			try {
				const result = await controller.dispatch(dispatchLine);
				if (result === "exit") {
					setExitPending(true);
					return;
				}
				if (result === "handled" || result === "dispatched") {
					setPrompt(controller.buildPrompt());
					return;
				}
				// Blocking result: array of output lines to commit to transcript
				if (Array.isArray(result) && result.length > 0) {
					const item: TranscriptItem = {
						id: nextId(),
						speaker: "output",
						lines: result,
					};
					setRenderState((previous) => ({
						...previous,
						transcript: [...previous.transcript, item],
					}));
				}
				setPrompt(controller.buildPrompt());
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const item: TranscriptItem = {
					id: nextId(),
					speaker: "output",
					lines: [`Error: ${message.replace(/[\r\n]+/g, " ")}`],
				};
				setRenderState((previous) => ({
					...previous,
					transcript: [...previous.transcript, item],
				}));
				setPrompt(controller.buildPrompt());
			} finally {
				submittingRef.current = false;
			}
		},
		// Menu state is read at submit time (menu-aware Enter above), so it must
		// be in the deps — a stale closure would complete against an old listing.
		[
			controller,
			menuKind,
			menuOpen,
			menuPartial,
			menuItems,
			menuSelIdx,
			refreshQueue,
			resetReverseSearch,
		],
	);

	// Drain one queued follow-up only after the previous Home run has genuinely
	// left the registry. This preserves conversational order without blocking the
	// composer or launching hidden parallel turns.
	useEffect(() => {
		if (
			submittingRef.current ||
			currentOwner() !== "composer" ||
			questionPrompt ||
			approvalPrompt ||
			controller.foregroundRun() ||
			queueRef.current.size === 0
		) {
			return;
		}
		const next = queueRef.current.takeNext();
		if (!next) return;
		refreshQueue();
		void handleSubmit(next, { bypassQueue: true, origin: "queued" });
	}, [
		approvalPrompt,
		controller,
		handleSubmit,
		panelStates,
		questionPrompt,
		refreshQueue,
		thinkingSince,
		interactionMode,
	]);

	return handleSubmit;
}
