import { useMutation, useQuery } from "@tanstack/react-query";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { ComposerStashMenu, useComposerStash } from "./workspace-chat-stash";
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
	hasMention,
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
	type ChatQueuedMessage,
	type PendingChatFile,
} from "@/lib/workspace-chat-state";
import { useReturnedMessages } from "./workspace-chat-queued";
import { BackgroundTask } from "./workspace-chat-task";

/** Turns whose suggestion was dismissed, for every composer on this page. */
const dismissedSuggestions = new Set<string>();

/** A sent message handed back to the message box. */
export type RestoredMessage = Pick<ChatQueuedMessage, "text" | "attachments">;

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
	recipientLoading = false,
	autoFocus,
	busy,
	onStop,
	renderFollowUps,
	modelControl,
	usage,
	fillRef,
	restoreRef,
}: {
	onDirectReadCreated?: (id: string) => void;
	/** Updates the message box without submitting it. */
	fillRef?: { current: FillComposer | null };
	/** Puts sent messages and their files back, after "Edit from here". */
	restoreRef?: { current: ((messages: RestoredMessage[]) => void) | null };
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
	/** Who answers is not known yet; a message sent now waits for it. */
	recipientLoading?: boolean;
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
		/**
		 * Sent before the recipient or the tedis it names were known: who answers
		 * is read when it goes out.
		 */
		answererUnread?: "recipient" | "mention";
		focus?: WorkspaceChatFocus;
		backgroundTask?: StartWorkspaceRun;
	};
	const waitingToSend = useRef<Submission[]>([]);
	const [waitingCount, setWaitingCount] = useState(0);
	const [waitingFor, setWaitingFor] = useState<"recipient" | "mention">();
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
	const {
		attachmentKey,
		selected,
		setSelected,
		setSelectedFiles,
		uploads,
		uploadingHeld,
	} = attachments;
	const previousDraft = useRef({
		workspaceId,
		draftConversationId,
		textScope,
		attachmentKey,
	});
	/** Puts messages that have not gone out back into the draft they came from. */
	const keepWaiting = (from: typeof previousDraft.current) => {
		if (!waitingToSend.current.length) return;
		const waiting = waitingToSend.current.splice(0);
		writeWorkspaceChatDraft(
			from.textScope,
			from.draftConversationId,
			[
				...waiting.map(({ text }) => text),
				readWorkspaceChatDraft(from.textScope, from.draftConversationId),
			]
				.filter(Boolean)
				.join("\n\n"),
		);
		writeDraftAttachments(
			from.attachmentKey,
			mergeComposerFiles([
				...waiting.flatMap(({ files }) => files),
				...readDraftAttachments(from.attachmentKey),
			]),
		);
	};
	useLayoutEffect(() => () => keepWaiting(previousDraft.current), []);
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
		keepWaiting(previous);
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
	// Messages handed back to the person go ahead of the draft.
	const restore = (messages: RestoredMessage[]) => {
		const text = messages.map((message) => message.text).join("\n\n");
		setDraft((current) => (current.trim() ? `${text}\n\n${current}` : text));
		setSelected((files) => mergeReturnedAttachments(files, messages));
	};
	// Stop hands back what the agent had not read.
	const returnedMessages = useReturnedMessages(state.returned, restore);
	const workingTurnId = activeTurn(state)?.turnId ?? null;
	const { textarea, dictation } = useComposerInputControls({
		canFocus: autoFocus && disabledReason === null,
		workspaceId,
		draftConversationId,
		textScope,
		setDraft,
		setDraftText,
	});
	if (restoreRef)
		restoreRef.current = (messages) => {
			restore(messages);
			textarea.current?.focus();
		};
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
		if (submitted) {
			const accepted = messageAccepted(state, submitted.id);
			if (!accepted && state.lastError?.clientTurnId !== submitted.id) return;
			setSubmitted(null);
			if (!accepted) {
				restoreSubmissions([submitted, ...waitingToSend.current.splice(0)]);
				return;
			}
		}
		const next = waitingToSend.current[0];
		if (!next) return;
		if (next.answererUnread) {
			if (recipientLoading) return;
			const mention = hasMention(next.text);
			if (mention && recipientPicker.roster === "loading") return;
			if (mention && recipientPicker.roster === "failed") {
				restoreSubmissions(waitingToSend.current.splice(0));
				toast.error(
					"The list of agents didn't load, so your message was not sent. Send it again to retry.",
				);
				return;
			}
			next.answerer = resolveComposerAnswerer(next.text, recipientPicker);
		}
		waitingToSend.current.shift();
		if (!sendSubmission(next))
			restoreSubmissions([next, ...waitingToSend.current.splice(0)]);
	});

	// Every change to the held messages also draws the composer again.
	useEffect(() => {
		setWaitingCount(waitingToSend.current.length);
		setWaitingFor(
			submitted ? undefined : waitingToSend.current[0]?.answererUnread,
		);
	});

	const read = useMutation({
		mutationFn: (input: DirectReadRequest) =>
			osDirectReadApi.kernelRuntime.executeReadOnlyTool(input),
		retry: false,
	});
	const command = directReadIntent(draft, selected.length > 0);
	const stash = useComposerStash({
		workspaceId,
		draft,
		setDraft,
		attachments,
	});
	const preferences = useQuery(userPreferencesQueryOptions());
	const lastTurn = state.turns.at(-1);
	const next = state.nextMessage;
	const [, setDismissals] = useState(0);
	const suggestion =
		preferences.data &&
		preferences.data.preferences.suggestNextMessage !== false &&
		next &&
		next.conversationId === state.conversationId &&
		next.turnId === lastTurn?.turnId &&
		lastTurn.status === "done" &&
		!busy &&
		!selected.length &&
		!dismissedSuggestions.has(next.turnId)
			? {
					text: next.text,
					dismiss: () => {
						dismissedSuggestions.add(next.turnId);
						setDismissals((count) => count + 1);
					},
				}
			: null;
	const [heldReady, setHeldReady] = useState(false);
	const submit = () => {
		if (read.isPending || uploadingHeld) return;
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
		if (selected.some((file) => file.held)) {
			void attachments.uploadHeld().then(setHeldReady);
			return;
		}
		const mentionUnread =
			recipientPicker.roster !== "ready" && hasMention(draft);
		if (mentionUnread && recipientPicker.roster === "failed")
			recipientPicker.reloadRoster();
		const answererUnread = recipientLoading
			? "recipient"
			: mentionUnread
				? "mention"
				: undefined;
		const focus = appSelection.read();
		const submission: Submission = {
			text: draft,
			files: selected,
			...(focus ? { focus } : {}),
			...(answererUnread
				? { answererUnread }
				: { answerer: resolveComposerAnswerer(draft, recipientPicker) }),
		};
		// In a new chat the first send also assigns the conversation id.
		if (submitted || answererUnread || waitingToSend.current.length)
			waitingToSend.current.push(submission);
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
	// Send was pressed; the files it waited for are uploaded now.
	useEffect(() => {
		if (!heldReady) return;
		setHeldReady(false);
		submit();
	}, [heldReady]);
	return (
		<>
			{renderFollowUps?.(waitingFor ? 0 : waitingCount)}
			<ChatMessageBox
				draft={draft}
				setDraft={setDraft}
				suggestion={suggestion}
				onStash={stash.shortcut}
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
				readOnly={read.isPending || uploadingHeld}
				sendBlocked={read.isPending}
				disabledReason={disabledReason}
				hasAttachments={selected.length > 0}
				uploadsBusy={uploads.busy || uploadingHeld}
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
						<ComposerStashMenu stash={stash} />
						{draft.trim() &&
						!disabledReason &&
						!recipientLoading &&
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
				{waitingFor ? (
					<p className="type-tedix-caption px-1 text-kumo-subtle" role="status">
						{waitingFor === "recipient"
							? "Your message goes out as soon as the recipient has loaded."
							: "Your message goes out as soon as the list of agents has loaded."}
					</p>
				) : null}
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
