/**
 * Modal interactions of the ink REPL that replace the composer while open:
 * the queued-draft inspector, the /sessions picker and the inline
 * approval/ask_human decision prompt.
 */

import { Box, Text } from "ink";
import { type RefObject, useCallback, useRef, useState } from "react";
import TextInput from "./composer-input";
import type {
	ApprovalPromptState,
	QuestionPromptState,
	ReplController,
	SessionPickerState,
} from "./ink-repl-types";
import { THEME_HEX } from "./theme";
import { DecisionDetail } from "./tui-detail";
import {
	approvalIdentity,
	type InteractionEvent,
	type InteractionMode,
	type KeyboardOwner,
	keyboardOwner,
	questionIdentity,
	transitionInteraction,
} from "./tui-interaction";

/** Ctrl-Q inspector for the full text of queued drafts. */
export function QueueDetail({
	decisionRows,
	interactionMode,
	screenReader,
}: {
	decisionRows: number;
	interactionMode: InteractionMode;
	screenReader: boolean;
}) {
	const queueDetailText =
		interactionMode.kind === "queue_detail"
			? interactionMode.entries
					.map(
						(message, index) =>
							`Queued draft ${index + 1}/${interactionMode.entries.length}\n\n${message}`,
					)
					.join("\n\n")
			: "";
	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={THEME_HEX.faint}
			paddingX={1}
			flexShrink={0}
		>
			<DecisionDetail
				text={queueDetailText}
				height={decisionRows}
				screenReader={screenReader}
				backHint="Ctrl-Q/Esc back"
			/>
		</Box>
	);
}

/** /sessions selector — dynamic/modal, never committed to scrollback. */
export function SessionPickerView({
	pickerVisibleRows,
	sessionPicker,
	sessionPickerSel,
}: {
	pickerVisibleRows: number;
	sessionPicker: SessionPickerState;
	sessionPickerSel: number;
}) {
	const pickerStart = Math.max(
		0,
		Math.min(
			sessionPickerSel - Math.floor(pickerVisibleRows / 2),
			sessionPicker.items.length - pickerVisibleRows,
		),
	);
	return (
		<Box flexDirection="column" marginBottom={1}>
			<Text bold>Resume a session</Text>
			{pickerStart > 0 ? <Text color={THEME_HEX.faint}> ↑ more</Text> : null}
			<Box
				flexDirection="column"
				height={Math.min(pickerVisibleRows, sessionPicker.items.length)}
				overflow="hidden"
				contentOffsetY={pickerStart}
			>
				<Box flexDirection="column" flexShrink={0}>
					{sessionPicker.items.map((item, index) => {
						const selected = index === sessionPickerSel;
						const current = item.id === sessionPicker.currentConversationId;
						const when = item.lastMessageAt
							? item.lastMessageAt.slice(0, 16).replace("T", " ")
							: "";
						return (
							<Text
								key={item.id}
								wrap="truncate"
								color={selected ? THEME_HEX.accent : undefined}
							>
								{`${selected ? "›" : " "} ${item.title}`}
								<Text color={THEME_HEX.faint}>
									{`${current ? "  · current" : ""}${when ? `  · ${when}` : ""}`}
								</Text>
							</Text>
						);
					})}
				</Box>
			</Box>
			{pickerStart + pickerVisibleRows < sessionPicker.items.length ? (
				<Text color={THEME_HEX.faint}> ↓ more</Text>
			) : null}
			<Text color={THEME_HEX.faint}>
				↑/↓ move · PgUp/PgDn page · Enter resume · Esc cancel
			</Text>
		</Box>
	);
}

/** Inline approval or ask_human prompt, with its Ctrl-O detail view. */
export function DecisionPrompt({
	approvalPrompt,
	controller,
	decisionRows,
	modal: {
		approvalSel,
		currentOwner,
		inspecting,
		questionDraft,
		questionEditing,
		questionEntrySubmitBlockedRef,
		questionSel,
		setQuestionDraft,
	},
	questionPrompt,
	screenReader,
}: {
	approvalPrompt: ApprovalPromptState | null;
	controller: ReplController;
	decisionRows: number;
	modal: ModalInteraction;
	questionPrompt: QuestionPromptState | null;
	screenReader: boolean;
}) {
	const questionChoices = questionPrompt
		? [
				...questionPrompt.options.map(
					(option, index) => `${index + 1}. ${option.label}`,
				),
				"Type your own answer",
			]
		: [];
	const approvalChoices = approvalPrompt
		? [
				"Approve once",
				`Always allow ${approvalPrompt.scopeLabel} this session`,
				"Reject",
			]
		: [];
	const questionFreeText = Boolean(questionPrompt && questionEditing);
	const decisionSummaryRows =
		Number(decisionRows >= 5) +
		Number(Boolean(approvalPrompt?.reason) && decisionRows >= 7) +
		Number(Boolean(approvalPrompt) && decisionRows >= 8);
	const choiceRows = Math.max(
		1,
		Math.min(
			questionPrompt ? questionChoices.length : approvalChoices.length,
			decisionRows - 2 - decisionSummaryRows - (questionFreeText ? 3 : 0),
		),
	);
	const choiceOffset = Math.max(
		0,
		(questionPrompt ? questionSel : approvalSel) - choiceRows + 1,
	);
	const detailText = questionPrompt
		? [questionPrompt.prompt, ...questionChoices].join("\n\n")
		: approvalPrompt
			? [
					`${approvalPrompt.targetLabel} needs approval`,
					approvalPrompt.detail,
					approvalPrompt.reason ? `Why: ${approvalPrompt.reason}` : "",
					`Scope: ${approvalPrompt.scopeLabel} (${approvalPrompt.scope})`,
					`Run ${approvalPrompt.homeRunId}`,
					...approvalChoices,
				]
					.filter(Boolean)
					.join("\n\n")
			: "";

	return (
		<Box
			flexDirection="column"
			borderStyle="round"
			borderColor={questionPrompt ? THEME_HEX.accent : THEME_HEX.warn}
			paddingX={1}
			flexShrink={0}
		>
			{inspecting ? (
				<DecisionDetail
					text={detailText}
					height={decisionRows}
					screenReader={screenReader}
				/>
			) : (
				<>
					<Text bold wrap="truncate">
						{questionPrompt
							? questionPrompt.resolving
								? "Sending your answer…"
								: "Home needs your input"
							: `${approvalPrompt!.targetLabel} needs approval${approvalPrompt!.resolving ? " · resolving…" : ""}`}
					</Text>
					{screenReader ? (
						<Text>{detailText}</Text>
					) : decisionRows >= 5 ? (
						<Text wrap="truncate">
							{(questionPrompt?.prompt ?? approvalPrompt?.detail ?? "").replace(
								/\s*\n\s*/g,
								" ",
							)}
						</Text>
					) : null}
					{approvalPrompt?.reason && decisionRows >= 7 && !screenReader ? (
						<Text
							wrap="truncate"
							color={THEME_HEX.faint}
						>{`Why: ${approvalPrompt.reason.replace(/\s*\n\s*/g, " ")}`}</Text>
					) : null}
					{approvalPrompt && decisionRows >= 8 && !screenReader ? (
						<Text
							color={THEME_HEX.faint}
							wrap="truncate"
						>{`Run ${approvalPrompt.homeRunId}`}</Text>
					) : null}
					<Box
						flexDirection="column"
						height={screenReader ? undefined : choiceRows}
						overflow={screenReader ? undefined : "hidden"}
						contentOffsetY={screenReader ? 0 : choiceOffset}
					>
						<Box flexDirection="column" flexShrink={0}>
							{(questionPrompt ? questionChoices : approvalChoices).map(
								(label, index) => (
									<Text
										key={index}
										wrap="truncate"
										aria-label={`${index === (questionPrompt ? questionSel : approvalSel) ? "Selected: " : ""}${label}`}
										color={
											index === (questionPrompt ? questionSel : approvalSel)
												? THEME_HEX.accent
												: undefined
										}
									>{`${index === (questionPrompt ? questionSel : approvalSel) ? "›" : " "} ${label.replace(/\s*\n\s*/g, " ")}`}</Text>
								),
							)}
						</Box>
					</Box>
					{questionPrompt && !questionPrompt.resolving ? (
						<Box
							display={questionEditing ? "flex" : "none"}
							borderStyle="round"
							borderColor={THEME_HEX.faint}
							paddingX={1}
						>
							<TextInput
								maxRows={1}
								value={questionDraft}
								onChange={(value) => {
									if (currentOwner() === "question_editor")
										setQuestionDraft(value);
								}}
								onSubmit={(answer) => {
									if (
										currentOwner() !== "question_editor" ||
										questionEntrySubmitBlockedRef.current ||
										questionPrompt.resolving
									)
										return;
									const trimmed = answer.trim();
									if (!trimmed) return;
									setQuestionDraft("");
									void controller.respondQuestion(trimmed);
								}}
								isInputActive={() => currentOwner() === "question_editor"}
								placeholder="Answer Home"
							/>
						</Box>
					) : null}
					<Text color={THEME_HEX.faint} wrap="truncate">
						{questionPrompt
							? questionEditing
								? "Ctrl-O inspect · Esc choices · Enter answer"
								: "Ctrl-O inspect · ↑/↓ move · number/Enter select · Esc leave unanswered"
							: "Ctrl-O inspect scope/details · ↑/↓ move · Enter select · Esc leave pending"}
					</Text>
				</>
			)}
		</Box>
	);
}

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
