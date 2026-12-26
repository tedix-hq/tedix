import { useMutation } from "@tanstack/react-query";
import { toast } from "@/components/kumo/toast";
import { osDirectReadApi } from "@/lib/api";
import { directReadIntent, type DirectReadRequest } from "./chat-direct-read";
import { newHomeConversationId } from "./chat-draft";
import {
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
	mergeReturnedAttachments,
	moveDraftAttachments,
	readDraftAttachments,
	toChatAttachmentInputs,
	useComposerAttachments,
	writeDraftAttachments,
} from "./composer-attachments";
import { ChatMessageBox } from "./chat-message-box";
import { composerPromptHistory } from "./composer-history";
import {
	type FillComposer,
	useComposerInputControls,
} from "./composer-input-controls";
import {
	resolveComposerAnswerer,
	useComposerRecipients,
} from "./composer-recipients";
import { WorkspaceChatSettings } from "./workspace-chat-settings";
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
	initialDraft,
	isolateNewDraftFiles,
	state,
	workspaceId,
	onBrowseResources,
	pinnedTediId,
	slot,
	placeholder = "Ask this workspace…",
	label = "Message the workspace",
	onSend,
	onDirectReadCreated,
	disabledReason,
	autoFocus,
	busy,
	onStop,
	renderFollowUps,
	modelControl,
	usage,
	fillRef,
}: {
	onDirectReadCreated?: (id: string) => void;
	/** Updates the message box without submitting it. */
	fillRef?: { current: FillComposer | null };
	/** The tedi that answers every message; the composer then offers no choice. */
	pinnedTediId: string | null;
	slot?: (canChooseWorkspace: boolean) => ReactNode;
	draftScope?: string;
	newDraftScope?: string;
	initialDraft?: string;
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
	/**
	 * What waits for the agent, above the message box. It is told how many
	 * messages this box still holds until the one before them is confirmed.
	 */
	renderFollowUps?: (waitingToSend: number) => ReactNode;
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
	const [waitingCount, setWaitingCount] = useState(0);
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
	const [draft, setDraftText] = useState(
		() =>
			readWorkspaceChatDraft(textScope, draftConversationId) ||
			(draftConversationId === null ? (initialDraft ?? "") : ""),
	);
	const recipientPicker = useComposerRecipients({
		workspaceId,
		draftConversationId,
		state,
		pinnedTediId,
		disabledReason,
	});
	const { setPickedTediId } = recipientPicker;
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
		// A new conversation gets its id with the first message. That is the
		// same conversation, so what is typed and attached stays.
		if (
			previous.workspaceId === workspaceId &&
			previous.draftConversationId === null &&
			draftConversationId !== null &&
			submitted?.conversationId === null &&
			client?.getConversationId() === draftConversationId
		) {
			moveDraftAttachments(previous.attachmentKey, attachmentKey);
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
		setDraftText(
			readWorkspaceChatDraft(textScope, draftConversationId) ||
				(draftConversationId === null ? (initialDraft ?? "") : ""),
		);
		setSubmitted(null);
	}, [
		attachmentKey,
		client,
		draftConversationId,
		initialDraft,
		submitted,
		textScope,
		workspaceId,
	]);
	useEffect(() => setSubmitted(null), [client]);
	// Stop hands back what the agent had not read: it goes ahead of the draft.
	const returnedMessages = useReturnedMessages(state.returned, (messages) => {
		const text = messages.map((message) => message.text).join("\n\n");
		setDraft((current) => (current.trim() ? `${text}\n\n${current}` : text));
		setSelected((files) => mergeReturnedAttachments(files, messages));
	});
	const workingTurnId = activeTurn(state)?.turnId ?? null;
	const { textarea, dictation } = useComposerInputControls({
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
			toChatAttachmentInputs(submission.files),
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

	// Every change to the held messages also draws the composer again.
	useEffect(() => setWaitingCount(waitingToSend.current.length));

	const read = useMutation({
		mutationFn: (input: DirectReadRequest) =>
			osDirectReadApi.kernelRuntime.executeReadOnlyTool(input),
		retry: false,
	});
	const command = directReadIntent(draft, selected.length > 0);
	const submit = () => {
		if (read.isPending) return;
		if (command) {
			if (typeof command === "string") {
				toast.error(command);
				return;
			}
			if (!onDirectReadCreated || draftConversationId || submitted || busy) {
				toast.error("Start a new private chat to use /read. Nothing was sent.");
				return;
			}
			if (disabledReason || uploads.busy) return;
			const conversationId = newHomeConversationId();
			read.mutate(
				{ ...command, conversationId, idempotencyKey: crypto.randomUUID() },
				{
					onSuccess: () => {
						setDraft("");
						onDirectReadCreated(conversationId);
					},
					onError: () =>
						toast.error(
							"The direct read failed. Check the tool name, arguments and access. Nothing was sent to an agent.",
						),
				},
			);
			return;
		}
		if (disabledReason || uploads.busy || (!draft.trim() && !selected.length))
			return;
		const answerer = resolveComposerAnswerer(draft, recipientPicker);
		const focus = appSelection.read();
		const submission: Submission = {
			text: draft,
			files: selected,
			...(focus ? { focus } : {}),
			answerer,
		};
		// In a new chat the first send also assigns the conversation id.
		if (submitted) waitingToSend.current.push(submission);
		else if (!sendSubmission(submission)) return;
		appSelection.clear?.(focus);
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
		<>
			{renderFollowUps?.(waitingCount)}
			<ChatMessageBox
				draft={draft}
				setDraft={setDraft}
				promptHistory={() => composerPromptHistory(state, draftConversationId)}
				textarea={textarea}
				fillRef={fillRef}
				mentions={{
					tedis: recipientPicker.recipients,
					label: recipientPicker.tediLabel,
					people: true,
					onPickTedi: setPickedTediId,
				}}
				dictation={dictation}
				readOnly={read.isPending}
				sendBlocked={read.isPending}
				disabledReason={disabledReason}
				hasAttachments={selected.length > 0}
				uploadsBusy={uploads.busy}
				addFiles={uploads.addFiles}
				onSubmit={submit}
				label={label}
				busy={busy}
				placeholder={placeholder}
				recipient={slot?.(
					!submitted &&
						draftConversationId === null &&
						!uploads.busy &&
						selected.length === 0 &&
						dictation.phase === "idle",
				)}
				settings={
					<WorkspaceChatSettings
						workspaceId={workspaceId}
						modelControl={modelControl}
						client={client}
						state={state}
						disabledReason={disabledReason}
						pinnedTediId={pinnedTediId}
						recipientPicker={recipientPicker}
					/>
				}
				usage={usage}
				steering={onStop !== null}
				stop={
					onStop && {
						runId: workingTurnId ?? "working",
						onStop: () => {
							if (workingTurnId) returnedMessages.stopped(workingTurnId);
							onStop();
						},
					}
				}
				tools={
					<>
						<ComposerAttachmentPicker
							workspaceId={workspaceId}
							onBrowseResources={onBrowseResources}
							textarea={textarea}
							attachments={attachments}
							disabledReason={disabledReason}
						/>
						{draft.trim() &&
						!disabledReason &&
						!command &&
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
									if (
										!sendSubmission({ text: draft, files: [], backgroundTask })
									)
										return false;
									setDraft("");
									return true;
								}}
							/>
						) : null}
					</>
				}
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
			</ChatMessageBox>
		</>
	);
}
