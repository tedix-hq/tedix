import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import type { WorkspaceChatComposerFile } from "./workspace-chat-attach";
import {
	ComposerAttachmentBar,
	ComposerAttachmentPicker,
} from "./composer-attachment-bar";
import {
	mergeComposerFiles,
	readDraftAttachments,
	useComposerAttachments,
	writeDraftAttachments,
} from "./composer-attachments";
import {
	ComposerInput,
	type FillComposer,
	useComposerInputControls,
} from "./composer-input";
import {
	ComposerToolbar,
	WORKSPACE_AGENT,
	useComposerRecipients,
} from "./composer-toolbar";
import { mentionedPeople } from "@/lib/workspace-chat-notify";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";
import { useWorkspaceChatFocus } from "@/lib/workspace-chat-focus";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import {
	readWorkspaceChatDraft,
	writeWorkspaceChatDraft,
} from "@/lib/workspace-chat-draft";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import { activeTurn } from "@/lib/workspace-chat-selectors";
import {
	type WorkspaceChatState,
	messageAccepted,
	type PendingChatFile,
} from "@/lib/workspace-chat-state";
import { useReturnedMessages } from "./workspace-chat-queued";
import { BackgroundTask } from "./workspace-chat-task";

export function Composer({
	client,
	draftConversationId,
	draftScope,
	newDraftScope,
	isolateNewDraftFiles,
	state,
	workspaceId,
	onBrowseResources,
	pinnedTediId,
	slot,
	placeholder = "Ask this workspace…",
	label = "Message the workspace",
	onSend,
	disabledReason,
	autoFocus,
	busy,
	onStop,
	modelControl,
	usage,
	fillRef,
}: {
	/** Updates the message box without submitting it. */
	fillRef?: { current: FillComposer | null };
	/** The tedi that answers every message; the composer then offers no choice. */
	pinnedTediId: string | null;
	slot?: (canChooseWorkspace: boolean) => ReactNode;
	draftScope?: string;
	newDraftScope?: string;
	isolateNewDraftFiles?: boolean;
	placeholder?: string;
	/** What the message box is called for screen readers. */
	label?: string;
	/** This conversation's usage ring, beside the model control. */
	usage?: ReactNode;
	workspaceId: string;
	onBrowseResources?: () => void;
	/** `answerer` is a tedi id, the workspace agent, or absent for the default. */
	onSend: (
		text: string,
		attachments?: WorkspaceChatAttachmentInput[],
		answerer?: string,
		files?: PendingChatFile[],
		focus?: WorkspaceChatFocus,
		backgroundTask?: StartWorkspaceRun,
	) => string | undefined;
	state: WorkspaceChatState;
	client: WorkspaceChatClient | null;
	draftConversationId: string | null;
	disabledReason: string | null;
	autoFocus: boolean;
	busy: boolean;
	/** Stops the running turn; `null` when nothing is running. */
	onStop: (() => void) | null;
	modelControl: ReactNode;
}) {
	const appSelection = useWorkspaceChatFocus();
	type Submission = {
		text: string;
		files: WorkspaceChatComposerFile[];
		answerer?: string;
		focus?: WorkspaceChatFocus;
		backgroundTask?: StartWorkspaceRun;
	};
	const waitingToSend = useRef<Submission[]>([]);
	const [submitted, setSubmitted] = useState<
		| (Submission & {
				id: string;
				conversationId: string | null;
		  })
		| null
	>(null);
	// An unsent message survives a reload and a switch to another conversation.
	const conversationScope = draftScope ?? workspaceId;
	const textScope =
		draftConversationId === null
			? (newDraftScope ?? conversationScope)
			: conversationScope;
	const [draft, setDraftText] = useState(() =>
		readWorkspaceChatDraft(textScope, draftConversationId),
	);
	const historyPosition = useRef<{ id: string; text: string } | null>(null);
	const historyCaret = useRef<number | null>(null);
	const recipientPicker = useComposerRecipients({
		workspaceId,
		draftConversationId,
		state,
		pinnedTediId,
		disabledReason,
	});
	const { recipients, pickedTediId, pickedTedi, setPickedTediId } =
		recipientPicker;
	const setDraft = (next: string | ((text: string) => string)) =>
		setDraftText((text) => {
			const value = typeof next === "function" ? next(text) : next;
			writeWorkspaceChatDraft(textScope, draftConversationId, value);
			return value;
		});
	const attachments = useComposerAttachments(
		workspaceId,
		draftConversationId,
		disabledReason,
		isolateNewDraftFiles ? textScope : conversationScope,
	);
	const { attachmentKey, selected, setSelected, setSelectedFiles, uploads } =
		attachments;
	const previousDraft = useRef({
		workspaceId,
		draftConversationId,
		textScope,
		attachmentKey,
	});
	useLayoutEffect(() => {
		const previous = previousDraft.current;
		previousDraft.current = {
			workspaceId,
			draftConversationId,
			textScope,
			attachmentKey,
		};
		if (
			previous.workspaceId === workspaceId &&
			previous.draftConversationId === draftConversationId &&
			previous.textScope === textScope &&
			previous.attachmentKey === attachmentKey
		)
			return;
		historyPosition.current = null;
		historyCaret.current = null;
		// A new conversation gets its id with the first message. That is the
		// same conversation, so what is typed and attached stays.
		if (
			previous.workspaceId === workspaceId &&
			previous.draftConversationId === null &&
			submitted?.conversationId === null &&
			client?.getConversationId() === draftConversationId
		) {
			const previousKey = previous.attachmentKey;
			const files = readDraftAttachments(previousKey);
			writeDraftAttachments(previousKey, []);
			writeDraftAttachments(attachmentKey, files);
			writeWorkspaceChatDraft(previous.textScope, null, "");
			setDraftText((text) => {
				writeWorkspaceChatDraft(textScope, draftConversationId, text);
				return text;
			});
			return;
		}
		if (waitingToSend.current.length) {
			const {
				draftConversationId: previousConversation,
				attachmentKey: previousKey,
			} = previous;
			const waiting = waitingToSend.current.splice(0);
			writeWorkspaceChatDraft(
				previous.textScope,
				previousConversation,
				[
					...waiting.map(({ text }) => text),
					readWorkspaceChatDraft(previous.textScope, previousConversation),
				]
					.filter(Boolean)
					.join("\n\n"),
			);
			writeDraftAttachments(
				previousKey,
				mergeComposerFiles([
					...waiting.flatMap(({ files }) => files),
					...readDraftAttachments(previousKey),
				]),
			);
		}
		setSelectedFiles(readDraftAttachments(attachmentKey));
		setPickedTediId(null);
		uploads.clear();
		setDraftText(readWorkspaceChatDraft(textScope, draftConversationId));
		setSubmitted(null);
	}, [
		attachmentKey,
		client,
		draftConversationId,
		submitted,
		textScope,
		workspaceId,
	]);
	useEffect(() => setSubmitted(null), [client]);
	// Stop hands back what the agent had not read: it goes ahead of the draft.
	const returnedMessages = useReturnedMessages(state.returned, (messages) => {
		const text = messages.map((message) => message.text).join("\n\n");
		setDraft((current) => (current.trim() ? `${text}\n\n${current}` : text));
		setSelected((files) =>
			mergeComposerFiles([
				...files,
				...messages
					.flatMap((message) => message.attachments ?? [])
					.filter(
						(file) => !files.some((item) => item.outputId === file.outputId),
					)
					.map(({ outputId, title, chatOnly }) => ({
						outputId,
						title,
						...(chatOnly ? { chatOnly } : {}),
					})),
			]),
		);
	});
	const workingTurnId = activeTurn(state)?.turnId ?? null;
	const { textarea, canDictate, dictation } = useComposerInputControls({
		canFocus: autoFocus && disabledReason === null,
		workspaceId,
		draftConversationId,
		textScope,
		setDraft,
		setDraftText,
	});
	const sendSubmission = (submission: Submission) => {
		const id = onSend(
			submission.text,
			submission.files.map(({ outputId, chatOnly }) => ({
				outputId,
				...(chatOnly ? { chatOnly } : {}),
			})),
			submission.answerer,
			submission.files,
			submission.focus,
			submission.backgroundTask,
		);
		if (!id) return false;
		returnedMessages.sent(id);
		setSubmitted({ ...submission, id, conversationId: draftConversationId });
		return true;
	};
	const restoreSubmissions = (submissions: Submission[]) => {
		const text = submissions.map((submission) => submission.text).join("\n\n");
		setDraft((current) => (current.trim() ? `${text}\n\n${current}` : text));
		setSelected((files) =>
			mergeComposerFiles([
				...submissions.flatMap((submission) => submission.files),
				...files,
			]),
		);
	};
	useEffect(() => {
		if (!submitted) return;
		if (messageAccepted(state, submitted.id)) {
			setSubmitted(null);
			const next = waitingToSend.current.shift();
			if (next && !sendSubmission(next))
				restoreSubmissions([next, ...waitingToSend.current.splice(0)]);
		} else if (state.lastError?.clientTurnId === submitted.id) {
			setSubmitted(null);
			restoreSubmissions([submitted, ...waitingToSend.current.splice(0)]);
		}
	});

	const submit = (event?: FormEvent) => {
		event?.preventDefault();
		if (dictation.phase !== "idle") {
			if (dictation.phase === "recording") dictation.stop();
			return;
		}
		if (disabledReason || uploads.busy || (!draft.trim() && !selected.length))
			return;
		const mentioned = mentionedPeople(
			draft,
			recipients.map(({ id, name }) => [id, name]),
		);
		const focus = appSelection.read();
		const submission: Submission = {
			text: draft,
			files: selected,
			...(focus ? { focus } : {}),
			answerer:
				mentioned.length === 1
					? mentioned[0]
					: pickedTediId === WORKSPACE_AGENT
						? WORKSPACE_AGENT
						: // Nobody picked: the store applies the workspace default.
							pickedTediId
							? pickedTedi?.id
							: undefined,
		};
		// In a new chat the first send also assigns the conversation id.
		if (submitted) waitingToSend.current.push(submission);
		else if (!sendSubmission(submission)) return;
		appSelection.clear?.(focus);
		historyPosition.current = null;
		setDraft("");
		setSelected(() => []);
		uploads.setNotice(null);
		// A mouse click on Send moved focus to the button; keep typing here. On
		// a phone, drop the keyboard instead.
		if (window.matchMedia?.("(pointer: coarse)").matches)
			textarea.current?.blur();
		else textarea.current?.focus({ preventScroll: true });
	};
	return (
		<form className="workspace-chat-composer" onSubmit={submit}>
			<div className="workspace-chat-composer-card">
				<ComposerInput
					draft={draft}
					setDraft={setDraft}
					draftConversationId={draftConversationId}
					state={state}
					historyPosition={historyPosition}
					historyCaret={historyCaret}
					textarea={textarea}
					fillRef={fillRef}
					recipientPicker={recipientPicker}
					dictation={dictation}
					disabledReason={disabledReason}
					hasAttachments={selected.length > 0}
					uploadsBusy={uploads.busy}
					addFiles={uploads.addFiles}
					submit={submit}
					label={label}
					busy={busy}
					placeholder={placeholder}
				>
					<WorkspaceChatFocusChip
						focus={disabledReason ? null : appSelection.focus}
						onRemove={() => {
							appSelection.clear?.(appSelection.focus);
							textarea.current?.focus();
						}}
					/>
					<ComposerAttachmentBar
						workspaceId={workspaceId}
						attachments={attachments}
					/>
				</ComposerInput>
				<ComposerToolbar
					workspaceId={workspaceId}
					modelControl={modelControl}
					usage={usage}
					slot={slot?.(
						!submitted &&
							draftConversationId === null &&
							!uploads.busy &&
							selected.length === 0 &&
							dictation.phase === "idle",
					)}
					client={client}
					state={state}
					disabledReason={disabledReason}
					pinnedTediId={pinnedTediId}
					recipientPicker={recipientPicker}
					canDictate={canDictate}
					dictation={dictation}
					onStop={
						onStop &&
						(() => {
							if (workingTurnId) returnedMessages.stopped(workingTurnId);
							onStop();
						})
					}
					workingTurnId={workingTurnId}
					draft={draft}
					hasAttachments={selected.length > 0}
					uploadsBusy={uploads.busy}
				>
					<ComposerAttachmentPicker
						workspaceId={workspaceId}
						onBrowseResources={onBrowseResources}
						textarea={textarea}
						attachments={attachments}
						disabledReason={disabledReason}
					/>
					{draft.trim() &&
					!disabledReason &&
					!submitted &&
					!uploads.busy &&
					!selected.length &&
					!appSelection.focus &&
					dictation.phase === "idle" &&
					state.approvalMode?.mode !== "read_only" ? (
						<BackgroundTask
							key={attachmentKey}
							draft={draft}
							mode={
								state.approvalMode?.backgroundMode ?? state.approvalMode?.mode
							}
							workspaceId={workspaceId}
							onStart={(backgroundTask) => {
								if (!sendSubmission({ text: draft, files: [], backgroundTask }))
									return false;
								setDraft("");
								return true;
							}}
						/>
					) : null}
				</ComposerToolbar>
			</div>
		</form>
	);
}
