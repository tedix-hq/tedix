import { useCallback, useRef, useState } from "react";
import type {
	ApprovalPromptState,
	QuestionPromptState,
	SessionPickerState,
} from "./ink-repl-types";
import {
	approvalIdentity,
	type InteractionEvent,
	type InteractionMode,
	keyboardOwner,
	questionIdentity,
	transitionInteraction,
} from "./tui-interaction";

/**
 * Selection and keyboard-ownership state for the REPL's modal interactions.
 * Each selection resets when its prompt identity changes; a new decision also
 * clears the free-text draft and returns to the default interaction mode.
 */
export function useModalInteraction({
	approvalPrompt,
	questionPrompt,
	sessionPicker,
}: {
	approvalPrompt: ApprovalPromptState | null;
	questionPrompt: QuestionPromptState | null;
	sessionPicker: SessionPickerState | null;
}) {
	const [, setSessionPickerSel] = useState(0);
	const sessionPickerSelRef = useRef(0);
	const sessionPickerIdentityRef = useRef<SessionPickerState | null>(null);
	if (sessionPickerIdentityRef.current !== sessionPicker) {
		sessionPickerIdentityRef.current = sessionPicker;
		if (sessionPicker) {
			const currentIndex = sessionPicker.items.findIndex(
				(item) => item.id === sessionPicker.currentConversationId,
			);
			sessionPickerSelRef.current = currentIndex >= 0 ? currentIndex : 0;
		} else {
			sessionPickerSelRef.current = 0;
		}
	}
	const sessionPickerSel = sessionPickerSelRef.current;
	const [, setApprovalSel] = useState(0);
	const approvalSelRef = useRef(0);
	const approvalKey = approvalIdentity(approvalPrompt);
	const approvalIdentityRef = useRef<string | null>(null);
	if (approvalIdentityRef.current !== approvalKey) {
		approvalIdentityRef.current = approvalKey;
		approvalSelRef.current = 0;
	}
	const approvalSel = approvalSelRef.current;
	const [, setQuestionSel] = useState(0);
	const questionSelRef = useRef(0);
	const questionKey = questionIdentity(questionPrompt);
	const questionIdentityRef = useRef<string | null>(null);
	if (questionIdentityRef.current !== questionKey) {
		questionIdentityRef.current = questionKey;
		questionSelRef.current = 0;
	}
	const questionSel = questionSelRef.current;
	const [questionDraft, setQuestionDraft] = useState("");
	const questionEntrySubmitBlockedRef = useRef(false);
	const interactionContext = {
		question: questionKey,
		approval: approvalKey,
		picker: Boolean(sessionPicker),
	};
	const interactionContextRef = useRef(interactionContext);
	interactionContextRef.current = interactionContext;
	const [interactionMode, setInteractionMode] = useState<InteractionMode>({
		kind: "default",
	});
	const interactionModeRef = useRef<InteractionMode>(interactionMode);
	const changeInteraction = useCallback((event: InteractionEvent) => {
		const next = transitionInteraction(
			interactionContextRef.current,
			interactionModeRef.current,
			event,
		);
		interactionModeRef.current = next;
		setInteractionMode(next);
	}, []);
	const currentOwner = () =>
		keyboardOwner(interactionContextRef.current, interactionModeRef.current);
	const owner = keyboardOwner(interactionContext, interactionMode);
	const inspecting = owner === "decision_detail";
	const queueInspecting = owner === "queue_detail";
	const questionEditing = owner === "question_editor";
	const decisionIdentity = questionKey ?? approvalKey;
	const decisionIdentityRef = useRef(decisionIdentity);
	if (decisionIdentityRef.current !== decisionIdentity) {
		decisionIdentityRef.current = decisionIdentity;
		setQuestionDraft("");
		interactionModeRef.current = { kind: "default" };
		setInteractionMode(interactionModeRef.current);
	}
	return {
		approvalSel,
		approvalSelRef,
		changeInteraction,
		currentOwner,
		inspecting,
		interactionMode,
		owner,
		questionDraft,
		questionEditing,
		questionEntrySubmitBlockedRef,
		questionSel,
		questionSelRef,
		queueInspecting,
		sessionPickerSel,
		sessionPickerSelRef,
		setApprovalSel,
		setQuestionDraft,
		setQuestionSel,
		setSessionPickerSel,
	};
}

export type ModalInteraction = ReturnType<typeof useModalInteraction>;
