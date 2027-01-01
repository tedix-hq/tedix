import { germanCopy } from "@/shared/os-copy-de";
import {
	ChatWithoutMemoryNote,
	ChatWithoutMemoryToggle,
} from "./chat-without-memory";
import { useMutation, useQuery } from "@tanstack/react-query";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { ComposerStashMenu, useComposerStash } from "./workspace-chat-stash";
import {
	markChatReferences,
	parseChatReferences,
} from "@tedix/api-contract/utils/chat-reference";
import {
	parseWorkspaceChatCommand,
	type WorkspaceChatCommand,
	WORKSPACE_CHAT_COMMANDS,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import { toast } from "@/components/kumo/toast";
import { PlanEndedNotice } from "@/components/plan-ended-notice";
import { osApi, osDirectReadApi } from "@/lib/api";
import { PLAN_ENDED_TITLE } from "@/lib/plan-ended";
import {
	composerFormattingSetting,
	followUpSetting,
} from "@/lib/browser-setting";
import {
	addChatMention,
	clearChatMentions,
	expandChatMentions,
	readChatMentions,
} from "@/lib/chat-mentions";
import { useChatQuotes, withQuotes } from "@/lib/chat-quotes";
import { ComposerQuotes } from "./composer-quotes";
import { ConfirmDialog } from "./confirm-dialog";
import { directReadIntent, type DirectReadCommand } from "./chat-direct-read";
import {
	type ReactNode,
	type RefObject,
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
import {
	ChatMessageBox,
	ChatRecipientMenu,
	WORKSPACE_AGENT_HINT,
} from "./chat-message-box";
import { composerPromptHistory } from "./composer-history";
import {
	type FillComposer,
	useComposerInputControls,
} from "./composer-input-controls";
import {
	hasMention,
	resolveComposerAnswerer,
	useComposerRecipients,
	WORKSPACE_AGENT,
} from "./composer-recipients";
import {
	WorkspaceChatSettings,
	type ChatEffortSetting,
} from "./workspace-chat-settings";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { useWorkspaceChatFocus } from "@/lib/workspace-chat-focus";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import {
	readWorkspaceChatDraft,
	writeWorkspaceChatDraft,
} from "@/lib/workspace-chat-draft";
import {
	forgetWaitingSend,
	keepQueuedSend,
} from "@/lib/workspace-chat-waiting";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import { activeTurn } from "@/lib/workspace-chat-selectors";
import {
	type WorkspaceChatState,
	messageAccepted,
	type ChatQueuedMessage,
	type PendingChatFile,
} from "@/lib/workspace-chat-state";
import { useReturnedMessages } from "./workspace-chat-queued";
import type { FollowUpShortcuts } from "./workspace-chat-follow-ups";
import { BackgroundTask } from "./workspace-chat-task";
import { WorkspaceChatGoalStrip } from "./workspace-chat-goal";

/** Turns whose suggestion was dismissed, for every composer on this page. */
const dismissedSuggestions = new Set<string>();
/** A sent message handed back to the message box. */
export type RestoredMessage = Pick<ChatQueuedMessage, "text" | "attachments">;
export type ComposerRouting = { chips: ReactNode; settings: ReactNode };

export function Composer({
	client,
	draftConversationId,
	newDraftScope,
	initialDraft,
	isolateNewDraftFiles,
	state,
	workspaceId,
	onBrowseResources,
	pinnedTediId,
	slot,
	placeholder = germanCopy(
		"Ask this workspace…",
		"Frage an diesen Arbeitsbereich …",
	),
	label = germanCopy(
		"Message the workspace",
		"Nachricht an den Arbeitsbereich",
	),
	onSend,
	onDirectReadCreated,
	disabledReason,
	disabledNotice,
	recipientLoading = false,
	autoFocus,
	busy,
	onStop,
	followUpShortcuts,
	onWaitingToSendChange,
	modelControl,
	modelLabel,
	effort,
	usage,
	notice,
	fillRef,
	restoreRef,
	quoteRef,
	askOnOpen,
	onFork,
	onSideQuestion,
	offerWithoutMemory = false,
}: {
	askOnOpen?: string;
	/** `/fork`; absent where this chat cannot be forked. */
	onFork?: () => void;
	/** `/side`; absent where no side chat can open. */
	onSideQuestion?: (question: string) => void;
	onDirectReadCreated?: (id: string) => void;
	/** Updates the message box without submitting it. */
	fillRef?: { current: FillComposer | null };
	/** Puts sent messages and their files back, after "Edit from here". */
	restoreRef?: { current: ((messages: RestoredMessage[]) => void) | null };
	/** Adds a passage of a reply beside the message. */
	quoteRef?: { current: ((text: string, comment?: string) => void) | null };
	/** The tedi that answers every message; the composer then offers no choice. */
	pinnedTediId: string | null;
	slot?: (canChooseWorkspace: boolean) => ComposerRouting;
	newDraftScope?: string;
	initialDraft?: string;
	isolateNewDraftFiles?: boolean;
	placeholder?: string;
	/** What the message box is called for screen readers. */
	label?: string;
	/** This conversation's usage ring, beside the model control. */
	usage?: ReactNode;
	/** Something to know before sending; it does not stop a message. */
	/** Shown above the message; reads the files added to it. */
	notice?: (files: WorkspaceChatComposerFile[]) => ReactNode;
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
		delivery?: "queue",
		initialApprovalMode?: ApprovalMode,
		withoutMemory?: boolean,
	) => string | undefined;
	/** A new chat here can start without memory. */
	offerWithoutMemory?: boolean;
	state: WorkspaceChatState;
	client: WorkspaceChatClient | null;
	draftConversationId: string | null;
	disabledReason: string | null;
	/** Says why the box is off, with the way on. */
	disabledNotice?: ReactNode;
	/** Who answers is not known yet; a message sent now waits for it. */
	recipientLoading?: boolean;
	autoFocus: boolean;
	busy: boolean;
	/** Stops the running turn; `null` when nothing is running. */
	onStop: (() => void) | null;
	followUpShortcuts?: RefObject<FollowUpShortcuts | null>;
	/** Messages this box still holds until the one before them is confirmed. */
	onWaitingToSendChange?: (count: number) => void;
	modelControl: ReactNode;
	modelLabel: string;
	effort?: ChatEffortSetting;
}) {
	const appSelection = useWorkspaceChatFocus();
	const formatting = composerFormattingSetting.use() === "on";
	const [draftApproval, setDraftApproval] = useState<{
		scope: string;
		mode: ApprovalMode;
	}>();
	const approvalScope = `${workspaceId}:${newDraftScope ?? ""}`;
	const draftMode =
		draftConversationId === null && draftApproval?.scope === approvalScope
			? draftApproval.mode
			: undefined;
	const [withoutMemoryIn, setWithoutMemoryIn] = useState<string>();
	const withoutMemory =
		offerWithoutMemory &&
		draftConversationId === null &&
		withoutMemoryIn === approvalScope;
	useEffect(() => {
		if (draftConversationId === null) return;
		setDraftApproval(undefined);
		setWithoutMemoryIn(undefined);
	}, [draftConversationId]);
	type Submission = {
		text: string;
		/** The part of `text` the person typed, without quotes. */
		typed?: string;
		files: WorkspaceChatComposerFile[];
		answerer?: string;
		/**
		 * Sent before the recipient or the tedis it names were known: who answers
		 * is read when it goes out.
		 */
		answererUnread?: "recipient" | "mention";
		focus?: WorkspaceChatFocus;
		backgroundTask?: StartWorkspaceRun;
		/** Picked `@` chats written as links; the box keeps `text`. */
		sendText?: string;
		delivery?: "queue";
	};
	const waitingToSend = useRef<Submission[]>([]);
	/** Copies of `waitingToSend` that outlive a closed tab, by where they are. */
	const keptWaiting = useRef(
		new Map<Submission, { scope: string; id: string }>(),
	);
	const forgetSentWaiting = () => {
		for (const [submission, { scope, id }] of keptWaiting.current)
			if (!waitingToSend.current.includes(submission)) {
				keptWaiting.current.delete(submission);
				forgetWaitingSend(scope, id);
			}
	};
	const [waitingCount, setWaitingCount] = useState(0);
	const [waitingFor, setWaitingFor] = useState<"recipient" | "mention">();
	useLayoutEffect(() => {
		onWaitingToSendChange?.(waitingFor ? 0 : waitingCount);
	}, [onWaitingToSendChange, waitingFor, waitingCount]);
	const [submitted, setSubmitted] = useState<
		| (Submission & {
				id: string;
				conversationId: string | null;
		  })
		| null
	>(null);
	// An unsent message survives a reload and a switch to another conversation.
	// Every page that shows this conversation shows the same unsent message.
	const textScope =
		draftConversationId === null ? (newDraftScope ?? workspaceId) : workspaceId;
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
	const [preparingBackgroundTask, setPreparingBackgroundTask] = useState(false);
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
		isolateNewDraftFiles ? textScope : workspaceId,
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
		forgetSentWaiting();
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
		setPreparingBackgroundTask(false);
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
		setSelected((files) => {
			const restored = mergeReturnedAttachments(
				files,
				messages,
				uploads.room(),
			);
			uploads.setNotice(restored.notice);
			return restored.files;
		});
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
			submission.sendText ?? submission.text,
			toChatAttachmentInputs(submission.files),
			submission.answerer,
			submission.files,
			submission.focus,
			submission.backgroundTask,
			submission.delivery,
			draftMode,
			withoutMemory,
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
			const typed = next.typed ?? next.text;
			const mention = hasMention(typed);
			if (mention && recipientPicker.roster === "loading") return;
			if (mention && recipientPicker.roster === "failed") {
				restoreSubmissions(waitingToSend.current.splice(0));
				toast.error(
					"The list of agents didn't load, so your message was not sent. Send it again to retry.",
				);
				return;
			}
			next.answerer = resolveComposerAnswerer(typed, recipientPicker);
		}
		waitingToSend.current.shift();
		if (!sendSubmission(next))
			restoreSubmissions([next, ...waitingToSend.current.splice(0)]);
	});

	// During a burst of synchronous socket renders, even same-value setters
	// can leave pending work after every commit and trip React's depth limit.
	useEffect(() => {
		const queue = waitingToSend.current;
		forgetSentWaiting();
		for (const submission of queue)
			if (!keptWaiting.current.has(submission)) {
				const id = crypto.randomUUID();
				keptWaiting.current.set(submission, { scope: textScope, id });
				keepQueuedSend(textScope, id, {
					conversationId: draftConversationId,
					text: submission.text,
				});
			}
		const reason = submitted ? undefined : queue[0]?.answererUnread;
		if (waitingCount !== queue.length) setWaitingCount(queue.length);
		if (waitingFor !== reason) setWaitingFor(reason);
	});

	const mentionsKey = `${textScope}:${draftConversationId ?? "new"}`;
	const quotes = useChatQuotes(mentionsKey);
	/** The whole message: the quotes, then what is typed. */
	const message = withQuotes(quotes.quotes, draft);
	/** The same with each picked `@` name written as what it stands for. */
	const expandedMessage = () =>
		withQuotes(
			quotes.quotes,
			expandChatMentions(draft, readChatMentions(mentionsKey)),
		);
	if (quoteRef)
		quoteRef.current = (text, comment) => {
			quotes.add(text, comment);
			textarea.current?.focus({ preventScroll: true });
		};
	const read = useMutation({
		mutationFn: (
			input: DirectReadCommand & { requestId: string; withoutMemory: boolean },
		) => osDirectReadApi.osWorkspaces.conversations.startRead(input),
		retry: false,
	});
	const command = directReadIntent(
		draft,
		selected.length > 0 || quotes.quotes.length > 0,
	);
	const stash = useComposerStash({
		workspaceId,
		draft: message,
		setDraft,
		attachments,
		onStashed: quotes.clear,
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
		!lastTurn.approvals.some(
			(approval) => !approval.automatic && approval.decision !== null,
		) &&
		!busy &&
		!selected.length &&
		!quotes.quotes.length &&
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
	const heldAlternate = useRef(false);
	const followUp = followUpSetting.use();
	// A linked private chat in a shared workspace waits for the person's answer.
	const [shareCheck, setShareCheck] = useState<
		| {
				alternate: boolean;
				/** The private chats' workspaces; absent while asking. */
				privateWorkspaceIds?: string[];
				text: string;
		  }
		| undefined
	>();
	/** Why this control cannot run now; `/side` and `/fork` run here. */
	const refusedControl = ({ name, argument }: WorkspaceChatCommand) => {
		if (selected.length) return `Remove attachments before using /${name}.`;
		if (quotes.quotes.length) return `Remove the quotes before using /${name}.`;
		if (name === "fork")
			return onFork ? null : "Send a message first, then /fork.";
		if (name === "side")
			return onSideQuestion
				? null
				: draftConversationId
					? "A side chat can't open from here."
					: "Send a message first, then /side.";
		const setsGoal = name === "goal" && argument !== "" && argument !== "clear";
		if (!setsGoal && !draftConversationId)
			return `Send a message first, then /${name}.`;
		if (busy && !(name === "goal" && argument === "clear" && state.goal))
			return `Wait for the reply to finish, or press Stop, before /${name}.`;
		return null;
	};
	const submit = (alternate = false, shared?: string) => {
		if (read.isPending || uploadingHeld || (shareCheck && !shared)) return;
		const control = parseWorkspaceChatCommand(draft);
		if (control) {
			if (disabledReason) return;
			// A goal can start a chat, so ask for its text instead of refusing.
			if (
				control.name === "goal" &&
				!control.argument &&
				!draftConversationId
			) {
				setDraft("/goal ");
				textarea.current?.focus({ preventScroll: true });
				toast.info(
					"After /goal, write what has to be true when the work is done, then send.",
				);
				return;
			}
			const refused = refusedControl(control);
			if (refused) {
				toast.error(refused);
				return;
			}
			if (control.name === "fork" || control.name === "side") {
				setDraft("");
				if (control.name === "fork") onFork!();
				else onSideQuestion!(control.argument);
				return;
			}
		}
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
			read.mutate(
				{ ...command, requestId: crypto.randomUUID(), withoutMemory },
				{
					onSuccess: ({ conversationId }) => {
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
		if (disabledReason || uploads.busy || (!message.trim() && !selected.length))
			return;
		if (selected.some((file) => file.held)) {
			heldAlternate.current = alternate;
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
		let sendText = shared;
		if (sendText === undefined) {
			const expanded = expandedMessage();
			// A confirmation is this send's answer, never text typed or pasted.
			sendText = markChatReferences(expanded, () => false);
			const elsewhere = parseChatReferences(sendText).filter(
				(reference) => reference.workspaceId !== workspaceId,
			);
			if (elsewhere.length) {
				checkSharing(alternate, sendText, elsewhere);
				return;
			}
		}
		const delivery =
			busy && (followUp === "queue") !== alternate
				? ("queue" as const)
				: undefined;
		const focus = appSelection.read();
		const submission: Submission = {
			text: message,
			files: selected,
			...(quotes.quotes.length ? { typed: draft } : {}),
			...(sendText === message ? {} : { sendText }),
			...(delivery ? { delivery } : {}),
			...(focus ? { focus } : {}),
			...(answererUnread
				? { answererUnread }
				: { answerer: resolveComposerAnswerer(draft, recipientPicker) }),
		};
		// In a new chat the first send also assigns the conversation id.
		if (submitted || answererUnread || waitingToSend.current.length)
			waitingToSend.current.push(submission);
		else if (!sendSubmission(submission)) return;
		clearChatMentions(mentionsKey);
		quotes.clear();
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
	const checkSharing = (
		alternate: boolean,
		text: string,
		references: ReturnType<typeof parseChatReferences>,
	) => {
		setShareCheck({ alternate, text });
		void osApi.workspaceUnread
			.chatReferenceAudience({
				workspaceId,
				sourceWorkspaceIds: [
					...new Set(references.map((reference) => reference.workspaceId)),
				].slice(0, 20),
			})
			.then(
				({ privateWorkspaceIds }) =>
					setShareCheck({ alternate, text, privateWorkspaceIds }),
				() => {
					setShareCheck(undefined);
					toast.error(
						"Couldn't check who would see the linked chat, so your message was not sent. Send it again to retry.",
					);
				},
			);
	};
	// Nothing to warn about: the answer sends the message.
	useEffect(() => {
		if (shareCheck?.privateWorkspaceIds?.length !== 0) return;
		setShareCheck(undefined);
		submit(shareCheck.alternate, shareCheck.text);
	}, [shareCheck]);
	const asked = useRef(false);
	useEffect(() => {
		if (
			asked.current ||
			!askOnOpen ||
			draft !== askOnOpen ||
			draftConversationId !== null ||
			disabledReason
		)
			return;
		asked.current = true;
		submit();
	}, [askOnOpen, disabledReason, draft, draftConversationId]);
	// Send was pressed; the files it waited for are uploaded now.
	useEffect(() => {
		if (!heldReady) return;
		setHeldReady(false);
		submit(heldAlternate.current);
	}, [heldReady]);
	const routing = slot?.(
		!submitted &&
			draftConversationId === null &&
			!uploads.busy &&
			selected.length === 0 &&
			dictation.phase === "idle",
	);
	const canPrepareBackgroundTask = Boolean(
		message.trim() &&
		!disabledReason &&
		!recipientLoading &&
		!command &&
		!parseWorkspaceChatCommand(draft) &&
		!submitted &&
		!uploads.busy &&
		!selected.length &&
		!appSelection.focus &&
		dictation.phase === "idle" &&
		(draftMode ?? state.approvalMode?.mode) !== "read_only",
	);
	if (preparingBackgroundTask && !canPrepareBackgroundTask) {
		setPreparingBackgroundTask(false);
	}
	return (
		<>
			{canPrepareBackgroundTask && (
				<BackgroundTask
					key={attachmentKey}
					open={preparingBackgroundTask}
					onOpenChange={setPreparingBackgroundTask}
					draft={message}
					mode={
						draftMode ??
						state.approvalMode?.backgroundMode ??
						state.approvalMode?.mode
					}
					workspaceId={workspaceId}
					onStart={(backgroundTask) => {
						if (!sendSubmission({ text: message, files: [], backgroundTask }))
							return false;
						setDraft("");
						quotes.clear();
						return true;
					}}
				/>
			)}
			<ConfirmDialog
				open={Boolean(shareCheck?.privateWorkspaceIds?.length)}
				onOpenChange={(open) => {
					if (!open) setShareCheck(undefined);
				}}
				title="Share a private chat here?"
				description="Your message links a chat only you can open. Others can open this workspace. If you send it, the agent can read that chat and what it says can appear here for them."
				confirmLabel="Send and share"
				pendingLabel="Sending…"
				isPending={false}
				onConfirm={() => {
					if (!shareCheck?.privateWorkspaceIds) return;
					const { alternate, text, privateWorkspaceIds } = shareCheck;
					setShareCheck(undefined);
					submit(
						alternate,
						markChatReferences(text, (reference) =>
							privateWorkspaceIds.includes(reference.workspaceId),
						),
					);
				}}
			/>
			<ChatMessageBox
				draft={draft}
				setDraft={setDraft}
				suggestion={suggestion}
				onStash={stash.shortcut}
				onEditFollowUp={() => followUpShortcuts?.current?.editLatest() ?? false}
				onSendFollowUp={() => followUpShortcuts?.current?.sendOldest() ?? false}
				commands={WORKSPACE_CHAT_COMMANDS}
				promptHistory={() => composerPromptHistory(state, draftConversationId)}
				textarea={textarea}
				formatting={formatting}
				fillRef={fillRef}
				mentions={{
					tedis: recipientPicker.recipients,
					label: recipientPicker.tediLabel,
					people: true,
					onPickTedi: setPickedTediId,
					chats: {
						currentId: draftConversationId,
						onPick: (chat) =>
							addChatMention(mentionsKey, chat.name, {
								workspaceId: chat.workspaceId,
								conversationId: chat.id,
							}),
					},
					files: {
						workspaceId,
						onPick: (file) =>
							attachments.addFile({ outputId: file.id, title: file.name }),
					},
					named: {
						models: state.models.map(({ id, label }) => ({ id, name: label })),
						onPick: (kind, { id, name }) =>
							addChatMention(
								mentionsKey,
								name,
								kind === "project" ? { projectId: id } : { modelId: id },
							),
					},
				}}
				dictation={dictation}
				readOnly={read.isPending || uploadingHeld || shareCheck !== undefined}
				sendBlocked={read.isPending || shareCheck !== undefined}
				disabledReason={disabledReason}
				disabledNotice={
					disabledReason === PLAN_ENDED_TITLE ? (
						<PlanEndedNotice />
					) : disabledReason ? (
						disabledNotice
					) : undefined
				}
				hasAttachments={selected.length > 0 || quotes.quotes.length > 0}
				uploadsBusy={uploads.busy || uploadingHeld}
				addFiles={uploads.addFiles}
				onSubmit={submit}
				followUp={followUp}
				label={label}
				placeholder={placeholder}
				recipient={
					routing ? (
						routing.chips
					) : !pinnedTediId &&
					  disabledReason === null &&
					  recipientPicker.recipients.length > 0 ? (
						<ChatRecipientMenu
							compactName={recipientPicker.pickedTedi ? undefined : "Agent"}
							defaultLabel="Workspace agent"
							defaultHint={WORKSPACE_AGENT_HINT}
							loading={false}
							name={recipientPicker.pickedTedi?.name ?? "Workspace agent"}
							onPick={(id) => setPickedTediId(id ?? WORKSPACE_AGENT)}
							tedis={recipientPicker.recipients.map((tedi) => ({
								id: tedi.id,
								name: recipientPicker.tediLabel(tedi),
							}))}
						/>
					) : null
				}
				settings={
					<WorkspaceChatSettings
						workspaceId={workspaceId}
						modelControl={modelControl}
						modelLabel={modelLabel}
						routing={routing?.settings}
						effort={effort}
						client={client}
						state={state}
						draftMode={draftMode}
						onDraftMode={(mode) =>
							setDraftApproval({ scope: approvalScope, mode })
						}
						disabledReason={disabledReason}
						unsentMessage={expandedMessage}
						onStash={
							disabledReason === null && (message.trim() || selected.length)
								? stash.shortcut
								: undefined
						}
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
							onPrepareBackgroundTask={
								canPrepareBackgroundTask
									? () => setPreparingBackgroundTask(true)
									: undefined
							}
						/>
						<ComposerStashMenu stash={stash} />
						{offerWithoutMemory &&
						draftConversationId === null &&
						disabledReason === null ? (
							<ChatWithoutMemoryToggle
								on={withoutMemory}
								onChange={(on) =>
									setWithoutMemoryIn(on ? approvalScope : undefined)
								}
							/>
						) : null}
					</>
				}
			>
				{disabledReason === null ? notice?.(selected) : null}
				{withoutMemory ? (
					<ChatWithoutMemoryNote
						onTurnOff={() => setWithoutMemoryIn(undefined)}
					/>
				) : null}
				{waitingFor ? (
					<p className="type-tedix-caption px-1 text-kumo-subtle" role="status">
						{waitingFor === "recipient"
							? "Your message goes out as soon as the recipient has loaded."
							: "Your message goes out as soon as the list of agents has loaded."}
					</p>
				) : null}
				{state.goal ? (
					<WorkspaceChatGoalStrip
						goal={state.goal}
						onClear={
							disabledReason ? undefined : () => void onSend("/goal clear")
						}
					/>
				) : null}
				<WorkspaceChatFocusChip
					focus={disabledReason ? null : appSelection.focus}
					onRemove={() => {
						appSelection.clear?.(appSelection.focus);
						textarea.current?.focus();
					}}
				/>
				<ComposerQuotes
					quotes={quotes}
					disabled={disabledReason !== null || shareCheck !== undefined}
					onRemoved={() => textarea.current?.focus()}
				/>
				<ComposerAttachmentBar
					workspaceId={workspaceId}
					attachments={attachments}
				/>
			</ChatMessageBox>
		</>
	);
}
