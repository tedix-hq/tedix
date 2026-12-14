import { WithTooltip } from "@/components/kumo/tooltip";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import { localWorkersAiRouteLabel } from "@/lib/local-inference";
import {
	Microphone,
	Paperclip,
	PaperPlaneRight,
	GearSix,
	WarningCircle,
} from "@phosphor-icons/react";
import {
	type FormEvent,
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseSkillReferences } from "@tedix/api-contract/utils/skill-reference";
import { ChatSkillPills } from "@/components/chat-skill-picker";
import {
	composerReachableSkills,
	filterComposerSkills,
	insertSkillReference,
	removeSkillReference,
} from "@/lib/chat-skill-picker";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { ComposerStopButton } from "@/components/composer-stop-button";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { DictationCapture } from "@/components/composer-dictation";
import {
	appendVoiceTranscript,
	dictationSupported,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import { ApprovalModePicker } from "@/components/workspace-chat-approval-mode";
import { mentionedPeople } from "@/lib/workspace-chat-notify";
import { WorkspaceChatResources } from "@/components/workspace-chat-resources";
import {
	CHAT_FILE_LIMIT,
	pastedFiles,
	useWorkspaceChatFileDrop,
	useWorkspaceChatUploads,
	type WorkspaceChatComposerFile,
	WorkspaceChatComposerFiles,
} from "@/components/workspace-chat-attach";
import { enterAddsLine, isImeComposing } from "@/lib/keyboard";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import { useWorkspaceChatFocus } from "@/lib/workspace-chat-focus";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
} from "@/lib/query-options/skills";
import {
	tediDetailQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import {
	workspaceDetailQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	readWorkspaceChatDraft,
	writeWorkspaceChatDraft,
} from "@/lib/workspace-chat-draft";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import { activeTurn } from "@/lib/workspace-chat-selectors";
import {
	type WorkspaceChatState,
	messageAccepted,
	type PendingChatFile,
} from "@/lib/workspace-chat-state";
import { useReturnedMessages } from "./workspace-chat-queued";
import {
	WorkspaceChatCommandMenu,
	chatMentionMatches,
	insertChatMention,
	workspaceChatCommand,
} from "./workspace-chat-command-menu";
import { receiveWorkspaceChatDrafts } from "@/lib/workspace-chat-draft-handoff";
import type { WorkspaceChatProps } from "./workspace-chat";

/** The picker's value when the person chose the workspace agent itself. */
export const WORKSPACE_AGENT = "agent";

function composerPromptHistory(
	state: WorkspaceChatState,
	conversationId: string | null,
) {
	const prompts = state.turns
		.filter((turn) => turn.conversationId === conversationId)
		.flatMap((turn) => [
			...(turn.runReport || turn.handedFrom
				? []
				: [{ ...turn, id: turn.turnId, at: turn.startedAt }]),
			...(turn.added ?? []).map((message) => ({
				...message,
				id: message.messageId,
			})),
		]);
	if (state.conversationId === conversationId) {
		for (const message of state.queued)
			prompts.push({ ...message, id: message.messageId });
	}
	const entries: { id: string; text: string }[] = [];
	for (const prompt of prompts.sort(
		(a, b) => Date.parse(a.at) - Date.parse(b.at),
	)) {
		if (
			prompt.authorKind !== "person" ||
			(prompt.authorId !== "" && prompt.authorId !== state.viewerId)
		)
			continue;
		const text = prompt.text.trim();
		if (!text) continue;
		if (entries.at(-1)?.text === text) entries.pop();
		entries.push({ id: prompt.id, text });
	}
	return entries;
}

// sessionStorage holds the attachment references, with local preview files
// retained in memory for the lifetime of the page.
const attachmentDrafts = new Map<string, WorkspaceChatComposerFile[]>();

function readDraftAttachments(key: string): WorkspaceChatComposerFile[] {
	const cached = attachmentDrafts.get(key) ?? [];
	try {
		const stored = sessionStorage.getItem(key);
		if (!stored) return [];
		const files = JSON.parse(stored) as WorkspaceChatComposerFile[];
		if (!Array.isArray(files)) return [];
		return files.map(
			(file) => cached.find((item) => item.outputId === file.outputId) ?? file,
		);
	} catch {
		return cached;
	}
}

function writeDraftAttachments(
	key: string,
	files: WorkspaceChatComposerFile[],
) {
	if (files.length) attachmentDrafts.set(key, files);
	else attachmentDrafts.delete(key);
	try {
		if (files.length) {
			sessionStorage.setItem(
				key,
				JSON.stringify(
					files.map(({ outputId, title, mimeType, chatOnly }) => ({
						outputId,
						title,
						mimeType,
						chatOnly,
					})),
				),
			);
		} else sessionStorage.removeItem(key);
	} catch {
		// The draft remains available in this page's memory.
	}
}

function draftAttachmentKey(
	workspaceId: string,
	conversationId: string | null,
) {
	return `tedix.workspace-chat.attachments.${JSON.stringify([workspaceId, conversationId])}`;
}

function mergeComposerFiles(files: WorkspaceChatComposerFile[]) {
	const byId = new Map<string, WorkspaceChatComposerFile>();
	for (const file of files) byId.set(file.outputId, file);
	return [...byId.values()].slice(0, CHAT_FILE_LIMIT);
}

export function Composer({
	client,
	draftConversationId,
	newDraftScope,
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
	/** Takes a starter prompt's text into the message box. */
	fillRef?: { current: ((text: string, append?: boolean) => boolean) | null };
	/** The tedi that answers every message; the composer then offers no choice. */
	pinnedTediId: string | null;
	slot?: WorkspaceChatProps["composerSlot"];
	newDraftScope?: string;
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
	const localAiRoute = localWorkersAiRouteLabel();
	const appSelection = useWorkspaceChatFocus();
	const attachmentPicker = useRef<HTMLInputElement>(null);
	type Submission = {
		text: string;
		files: WorkspaceChatComposerFile[];
		answerer?: string;
		focus?: WorkspaceChatFocus;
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
	const textScope =
		draftConversationId === null ? (newDraftScope ?? workspaceId) : workspaceId;
	const [draft, setDraftText] = useState(() =>
		readWorkspaceChatDraft(textScope, draftConversationId),
	);
	const historyPosition = useRef<{ id: string; text: string } | null>(null);
	const historyCaret = useRef<number | null>(null);
	const [pickedTediId, setPickedTediId] = useState<string | null>(null);
	const composerQueryClient = useQueryClient();
	const [raisingMode, setRaisingMode] = useState(false);
	const conversationId = state.conversationId;
	// Picking a mode above the workspace's limit raises the limit first; the
	// server refuses it for someone who may not change the workspace.
	const raiseApprovalMode = (mode: ApprovalMode) => {
		if (!client || !conversationId) return;
		setRaisingMode(true);
		void osApi.osWorkspaces.workspaces
			.setAgentAccess({ workspaceId, highestApprovalMode: mode })
			.then(() => {
				client.setApprovalMode(conversationId, mode);
				void composerQueryClient.invalidateQueries({
					queryKey: osQueryKeys.workspaces(),
				});
			})
			.catch((error: unknown) =>
				toast.error(
					errorMessage(error, "This workspace's approval limit wasn't changed"),
				),
			)
			.finally(() => setRaisingMode(false));
	};
	const tedis = useQuery({
		...tediRosterQueryOptions(100, { status: "active" }),
		enabled: disabledReason === null && !pinnedTediId,
		staleTime: 60_000,
	});
	const workspaceDetail = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		enabled: disabledReason === null && !pinnedTediId,
		staleTime: 60_000,
	});
	const defaultTediId = workspaceDetail.data?.workspace.defaultTediId ?? null;
	const listed = tedis.data?.data ?? [];
	// The roster is one page; a default tedi outside it is read by its id, so
	// the picker names the tedi that actually answers.
	const defaultTediRead = useQuery({
		...tediDetailQueryOptions(defaultTediId ?? ""),
		enabled:
			defaultTediId !== null &&
			tedis.isSuccess &&
			!listed.some((tedi) => tedi.id === defaultTediId),
		staleTime: 60_000,
	});
	const roster =
		defaultTediRead.data && !listed.some((tedi) => tedi.id === defaultTediId)
			? [...listed, defaultTediRead.data]
			: listed;
	// A personal tedi's owner is recorded under the sign-in id, the one the
	// presence read returns, never the account profile's id.
	const presence = useQuery({
		...workspacePresenceQueryOptions(workspaceId),
		enabled:
			disabledReason === null &&
			roster.some((tedi) => tedi.scope === "personal"),
	});
	const ownerId = presence.data?.userId;
	const recipients = roster
		.filter((tedi) => mayPickWorkspaceTedi(tedi, ownerId))
		.map((tedi) => ({ id: tedi.id, name: tedi.displayName ?? tedi.name }));
	// Answers when nobody is picked; offered only when this person may pick it.
	const defaultTedi = recipients.find((tedi) => tedi.id === defaultTediId);
	const savedRecipient = state.conversations.find(
		(row) => row.id === draftConversationId,
	)?.tediId;
	const displayedTediId =
		pickedTediId ??
		(savedRecipient === undefined ? defaultTediId : savedRecipient);
	const pickedTedi = recipients.find((tedi) => tedi.id === displayedTediId);
	const tediLabel = (tedi: { id: string; name: string }) =>
		tedi.id === defaultTedi?.id
			? `${tedi.name} (workspace default)`
			: tedi.name;
	const [selection, setSelection] = useState<{
		draft: string;
		caret: number | null;
	}>({
		draft: "",
		caret: 0,
	});
	const [commandDismissed, setCommandDismissed] = useState(false);
	const [commandIndex, setCommandIndex] = useState(-1);
	const [composerScrollTop, setComposerScrollTop] = useState(0);
	const setDraft = (next: string | ((text: string) => string)) =>
		setDraftText((text) => {
			const value = typeof next === "function" ? next(text) : next;
			writeWorkspaceChatDraft(textScope, draftConversationId, value);
			return value;
		});
	const attachmentKey = draftAttachmentKey(workspaceId, draftConversationId);
	const [selected, setSelectedFiles] = useState(() =>
		readDraftAttachments(attachmentKey),
	);
	const setSelected = (
		update: (files: WorkspaceChatComposerFile[]) => WorkspaceChatComposerFile[],
	) => {
		const files = update(readDraftAttachments(attachmentKey));
		writeDraftAttachments(attachmentKey, files);
		setSelectedFiles(files);
	};
	// New uploads join files picked from the workspace in the current draft.
	const uploads = useWorkspaceChatUploads({
		workspaceId,
		attachedCount: selected.length,
		onAttached: (file) =>
			setSelected((files) =>
				files.some((item) => item.outputId === file.outputId) ||
				files.length >= CHAT_FILE_LIMIT
					? files
					: [...files, file],
			),
	});
	useWorkspaceChatFileDrop(
		disabledReason === null
			? { onFiles: uploads.addFiles, full: uploads.full }
			: null,
	);
	const previousDraft = useRef({ workspaceId, draftConversationId, textScope });
	useLayoutEffect(() => {
		const previous = previousDraft.current;
		previousDraft.current = { workspaceId, draftConversationId, textScope };
		if (
			previous.workspaceId === workspaceId &&
			previous.draftConversationId === draftConversationId &&
			previous.textScope === textScope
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
			const previousKey = draftAttachmentKey(workspaceId, null);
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
				workspaceId: previousWorkspace,
				draftConversationId: previousConversation,
			} = previous;
			const previousKey = draftAttachmentKey(
				previousWorkspace,
				previousConversation,
			);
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
			[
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
			].slice(0, 5),
		);
	});
	const workingTurnId = activeTurn(state)?.turnId ?? null;
	const textarea = useRef<HTMLTextAreaElement | null>(null);
	useLayoutEffect(() => {
		const caret = historyCaret.current;
		if (caret === null) return;
		historyCaret.current = null;
		textarea.current?.setSelectionRange(caret, caret);
	});
	const canFocus = autoFocus && disabledReason === null;
	useEffect(() => {
		if (!canFocus) return;
		const previousFocus = document.activeElement;
		const frame = requestAnimationFrame(() => {
			// A control the person reached after opening the chat keeps focus.
			if (
				document.activeElement !== previousFocus &&
				document.activeElement !== document.body
			)
				return;
			textarea.current?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [canFocus, draftConversationId, workspaceId]);
	useEffect(() => {
		if (!fillRef) return;
		fillRef.current = (text, append) => {
			const input = textarea.current;
			if (!input || input.disabled || input.hidden) return false;
			historyPosition.current = null;
			setCommandDismissed(false);
			setDraft(append ? (current) => current + text : text);
			input.focus({ preventScroll: true });
			return true;
		};
		return () => {
			fillRef.current = null;
		};
	});
	const [canDictate] = useState(dictationSupported);
	const dictation = useComposerDictation((transcript) => {
		setDraft((text) => appendVoiceTranscript(text, transcript));
		textarea.current?.focus();
	});
	// Text another pane hands over (an app's errors) goes after what is
	// typed. It is not sent: the person reads it, changes it and sends it.
	useEffect(
		() =>
			receiveWorkspaceChatDrafts(workspaceId, (text) => {
				setDraftText((current) => {
					const value = current.trim() ? `${current}\n\n${text}` : text;
					writeWorkspaceChatDraft(textScope, draftConversationId, value);
					return value;
				});
				textarea.current?.focus();
			}),
		[workspaceId, draftConversationId, textScope],
	);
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
		if (disabledReason || uploads.busy || !draft.trim()) return;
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
		// A mouse click on Send moved focus to the button; keep typing here. On
		// a phone, drop the keyboard instead.
		if (window.matchMedia?.("(pointer: coarse)").matches)
			textarea.current?.blur();
		else textarea.current?.focus({ preventScroll: true });
	};
	const caret = selection.draft === draft ? selection.caret : draft.length;
	const command =
		caret !== null && disabledReason === null && dictation.phase === "idle"
			? workspaceChatCommand(draft, caret)
			: null;
	const skillTrigger = command?.kind === "skill" ? command.query : null;
	const commandListId = useId();
	// Archived skills and improvement copies are dropped on the server; a
	// large catalog otherwise fills the bounded page with skills the picker
	// never offers, and `/` shows nothing.
	const skillCatalog = useQuery({
		...skillCatalogQueryOptions({
			limit: SKILL_CATALOG_LIMIT,
			excludeArchived: true,
			excludeImprovements: true,
		}),
		enabled: skillTrigger !== null && !commandDismissed,
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
	const reachableSkills = useMemo(
		() => composerReachableSkills(skillCatalog.data?.entries ?? []),
		[skillCatalog.data],
	);
	const skillMatches = useMemo(
		() =>
			skillTrigger === null
				? []
				: filterComposerSkills(reachableSkills, skillTrigger),
		[reachableSkills, skillTrigger],
	);
	const mentionPeople = useChatMentionPeople(
		command?.kind === "mention" && !commandDismissed,
	);
	const mentionMatches =
		command?.kind === "mention"
			? chatMentionMatches(command.query, recipients, mentionPeople)
			: [];
	const commandItems =
		command?.kind === "mention"
			? mentionMatches.map((recipient) => ({
					id: `${recipient.kind}:${recipient.id}`,
					title:
						recipient.kind === "tedi" ? tediLabel(recipient) : recipient.name,
					detail: recipient.kind === "person" ? "Person" : "Tedi",
				}))
			: skillMatches.map((skill) => ({ ...skill, detail: skill.slug }));
	const commandLoading = command?.kind === "skill" && skillCatalog.isPending;
	const commandError = command?.kind === "skill" && skillCatalog.isError;
	const commandOpen =
		command !== null &&
		!commandDismissed &&
		(commandLoading || commandError || commandItems.length > 0);
	const activeCommandIndex = Math.min(
		command?.kind === "mention" ? Math.max(0, commandIndex) : commandIndex,
		commandItems.length - 1,
	);
	const skillPills = useMemo(() => {
		const titles = new Map(
			reachableSkills.map((skill) => [skill.slug, skill.title]),
		);
		return parseSkillReferences(draft).map((slug) => ({
			slug,
			title: titles.get(slug) ?? slug,
		}));
	}, [draft, reachableSkills]);
	const confirmCommand = (index: number) => {
		if (!command) return;
		if (command.kind === "mention") {
			const recipient = mentionMatches[index];
			if (!recipient) return;
			const { draft: nextDraft, caret: nextCaret } = insertChatMention(
				draft,
				command,
				recipient.name,
			);
			historyCaret.current = nextCaret;
			setSelection({ draft: nextDraft, caret: nextCaret });
			setDraft(nextDraft);
			if (recipient.kind === "tedi") setPickedTediId(recipient.id);
		} else {
			const before = draft.slice(0, command.start);
			const after = draft.slice(command.end);
			const skill = skillMatches[index];
			if (!skill) return;
			setDraft(insertSkillReference(before + after, skill.slug));
		}
		setCommandDismissed(true);
		setCommandIndex(-1);
		textarea.current?.focus();
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (commandOpen && !isImeComposing(event)) {
			const forward =
				event.key === "ArrowDown" ||
				(command.kind === "mention" && event.key === "ArrowRight");
			const backward =
				event.key === "ArrowUp" ||
				(command.kind === "mention" && event.key === "ArrowLeft");
			if (
				commandItems.length > 0 &&
				(forward || backward) &&
				!event.shiftKey &&
				!event.altKey &&
				!event.ctrlKey &&
				!event.metaKey
			) {
				event.preventDefault();
				const next = activeCommandIndex + (forward ? 1 : -1);
				setCommandIndex(
					next < 0 ? commandItems.length - 1 : next % commandItems.length,
				);
				return;
			}
			// Slash text still sends on Enter until a skill is highlighted.
			if (
				!event.shiftKey &&
				activeCommandIndex >= 0 &&
				(event.key === "Enter" ||
					(event.key === "Tab" && command.kind === "mention"))
			) {
				event.preventDefault();
				confirmCommand(activeCommandIndex);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				setCommandDismissed(true);
				return;
			}
		}
		const backward = event.key === "ArrowUp";
		if (
			(backward || event.key === "ArrowDown") &&
			!commandOpen &&
			!event.shiftKey &&
			!event.altKey &&
			!event.metaKey &&
			!event.ctrlKey &&
			!isImeComposing(event) &&
			!selected.length &&
			!uploads.busy
		) {
			const edge = backward ? 0 : draft.length;
			const { selectionStart, selectionEnd } = event.currentTarget;
			if (selectionStart === edge && selectionEnd === edge) {
				const recalled = historyPosition.current;
				if (draft === "" || recalled?.text === draft) {
					const entries = composerPromptHistory(state, draftConversationId);
					let active = -1;
					if (recalled?.text === draft) {
						active = entries.findIndex(({ id }) => id === recalled.id);
						if (active < 0)
							active = entries.findLastIndex(({ text }) => text === draft);
					}
					const entry = backward
						? entries[draft === "" ? entries.length - 1 : active - 1]
						: entries[active + 1];
					if ((backward && entry) || (!backward && active >= 0)) {
						const text = entry?.text ?? "";
						event.preventDefault();
						historyPosition.current = entry ?? null;
						historyCaret.current = backward ? 0 : text.length;
						setDraft(text);
						return;
					}
				}
			}
		}
		if (
			event.key === "Enter" &&
			!event.shiftKey &&
			!isImeComposing(event) &&
			!enterAddsLine(event)
		) {
			event.preventDefault();
			// A held key repeats Enter; only the first press sends.
			if (!event.repeat) submit();
		}
	};
	return (
		<form className="workspace-chat-composer" onSubmit={submit}>
			<div className="workspace-chat-composer-card">
				{commandOpen && textarea.current && caret !== null ? (
					<WorkspaceChatCommandMenu
						activeIndex={activeCommandIndex}
						input={textarea.current}
						caret={caret}
						draft={draft}
						scrollTop={composerScrollTop}
						kind={command.kind}
						error={commandError}
						listId={commandListId}
						loading={commandLoading}
						onDismiss={() => setCommandDismissed(true)}
						onRetry={() => void skillCatalog.refetch()}
						onHighlight={setCommandIndex}
						onSelect={confirmCommand}
						items={commandItems}
					/>
				) : null}
				<ChatSkillPills
					skills={skillPills}
					onRemove={(slug) => {
						setDraft(removeSkillReference(draft, slug));
						textarea.current?.focus();
					}}
				/>
				<WorkspaceChatFocusChip
					focus={disabledReason ? null : appSelection.focus}
					onRemove={() => {
						appSelection.clear?.(appSelection.focus);
						textarea.current?.focus();
					}}
				/>
				<WorkspaceChatComposerFiles
					workspaceId={workspaceId}
					files={selected}
					uploads={uploads.uploads}
					notice={uploads.notice}
					onRemove={(outputId) =>
						setSelected((files) =>
							files.filter((item) => item.outputId !== outputId),
						)
					}
					onRemoveUpload={uploads.remove}
				/>
				{dictation.error ? (
					<Alert variant="destructive">
						<WarningCircle aria-hidden />
						<AlertDescription>{dictation.error}</AlertDescription>
					</Alert>
				) : null}
				{dictation.phase !== "idle" ? (
					<DictationCapture dictation={dictation} className="px-0" />
				) : null}
				<Textarea
					data-workspace-chat-input=""
					aria-label={label}
					aria-autocomplete="list"
					aria-controls={
						commandOpen && commandItems.length ? commandListId : undefined
					}
					aria-activedescendant={
						commandOpen && activeCommandIndex >= 0
							? `${commandListId}-option-${activeCommandIndex}`
							: undefined
					}
					className="workspace-chat-composer-input"
					disabled={disabledReason !== null}
					onChange={(event) => {
						historyPosition.current = null;
						const input = event.currentTarget;
						setSelection({ draft: input.value, caret: input.selectionStart });
						setCommandDismissed(false);
						setCommandIndex(-1);
						setDraft(input.value);
					}}
					onSelect={(event) => {
						const input = event.currentTarget;
						const next =
							input.selectionStart === input.selectionEnd
								? input.selectionStart
								: null;
						if (next === caret && input.value === draft) return;
						setSelection({ draft: input.value, caret: next });
						setCommandDismissed(false);
						setCommandIndex(-1);
					}}
					onBlur={(event) => {
						if (
							!(event.relatedTarget instanceof Element) ||
							!event.relatedTarget.closest("[data-workspace-chat-command-menu]")
						)
							setCommandDismissed(true);
					}}
					onKeyDown={onKeyDown}
					onScroll={(event) =>
						setComposerScrollTop(event.currentTarget.scrollTop)
					}
					onPaste={(event) => {
						const files = pastedFiles(event);
						if (files.length === 0) return;
						event.preventDefault();
						uploads.addFiles(files);
					}}
					placeholder={
						disabledReason ??
						(busy ? "Add to what the agent is working on…" : placeholder)
					}
					ref={textarea}
					rows={1}
					value={draft}
					hidden={dictation.phase !== "idle"}
				/>
				<div className="workspace-chat-composer-row">
					{onBrowseResources ? (
						<WorkspaceChatResources
							workspaceId={workspaceId}
							onBrowseResources={onBrowseResources}
							messageBox={textarea}
							selectedIds={selected.map((file) => file.outputId)}
							onUploadFiles={uploads.addFiles}
							onSelect={(file) =>
								setSelected((files) =>
									files.some((item) => item.outputId === file.outputId) ||
									files.length >= 5
										? files
										: [...files, file],
								)
							}
						/>
					) : (
						<>
							<input
								ref={attachmentPicker}
								type="file"
								multiple
								hidden
								disabled={disabledReason !== null}
								onChange={(event) => {
									const files = Array.from(event.currentTarget.files ?? []);
									event.currentTarget.value = "";
									uploads.addFiles(files);
								}}
							/>
							<WithTooltip label="Attach files">
								<Button
									aria-label="Attach files"
									className="text-kumo-subtle"
									disabled={disabledReason !== null}
									onClick={() => attachmentPicker.current?.click()}
									size="icon-sm"
									type="button"
									variant="ghost"
								>
									<Paperclip aria-hidden size={16} />
								</Button>
							</WithTooltip>
						</>
					)}
					<div className="workspace-chat-meta">
						{slot?.(
							!submitted &&
								draftConversationId === null &&
								!uploads.busy &&
								selected.length === 0 &&
								dictation.phase === "idle",
						)}
						{localAiRoute ? (
							<span
								className="type-tedix-caption text-kumo-subtle"
								title="Model requests are billed to your Cloudflare account"
							>
								{localAiRoute}
							</span>
						) : null}
						{modelControl ||
						(disabledReason === null &&
							(state.approvalMode ||
								(!pinnedTediId && recipients.length > 0))) ? (
							<PopoverRoot>
								<Tooltip>
									<TooltipTrigger
										render={
											<PopoverTrigger
												render={
													<Button
														aria-label="Chat settings"
														className="text-kumo-subtle"
														size="icon-sm"
														type="button"
														variant="ghost"
													/>
												}
											/>
										}
									>
										<GearSix aria-hidden size={16} />
									</TooltipTrigger>
									<TooltipContent>Chat settings</TooltipContent>
								</Tooltip>
								<PopoverContent
									align="end"
									side="top"
									className="grid min-w-48 gap-2 p-3"
								>
									<PopoverTitle className="sr-only">Chat settings</PopoverTitle>
									{!pinnedTediId &&
									recipients.length > 0 &&
									disabledReason === null ? (
										<>
											<span className="type-tedix-label text-kumo-subtle">
												Agent
											</span>
											<Select
												value={pickedTedi?.id ?? ""}
												onValueChange={(id) =>
													setPickedTediId(id || WORKSPACE_AGENT)
												}
												disabled={client === null}
											>
												<SelectTrigger
													aria-label="Replying agent"
													className="workspace-chat-meta-button"
													size="sm"
												>
													<SelectValue>
														{pickedTedi ? pickedTedi.name : "Workspace agent"}
													</SelectValue>
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="">Workspace agent</SelectItem>
													{recipients.map((tedi) => (
														<SelectItem key={tedi.id} value={tedi.id}>
															{tediLabel(tedi)}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										</>
									) : null}
									{conversationId &&
									state.approvalMode &&
									disabledReason === null ? (
										<>
											<span className="type-tedix-label text-kumo-subtle">
												Approval mode
											</span>
											<ApprovalModePicker
												state={state.approvalMode}
												onChange={(mode) =>
													client?.setApprovalMode(conversationId, mode)
												}
												onRaise={raiseApprovalMode}
												disabled={client === null || raisingMode}
											/>
										</>
									) : null}
									{state.commandRules.length > 0 && disabledReason === null ? (
										<Collapsible>
											<CollapsibleDefaultTrigger>
												Saved command rules
											</CollapsibleDefaultTrigger>
											<CollapsibleDefaultContent>
												<ul className="m-0 grid max-h-60 list-none gap-2 overflow-auto p-0">
													{state.commandRules.map(({ id, machine, input }) => (
														<li key={id} className="grid gap-1">
															<Text role="caption" tone="secondary">
																{sanitizeUntrustedText(machine)} ·{" "}
																{input.workspace || input.folder
																	? sanitizeUntrustedText(
																			input.workspace ?? input.folder ?? "",
																		)
																	: "Chat’s working folder"}
																{input.background ? " · Background" : ""}
																{input.timeoutSeconds
																	? ` · ${input.timeoutSeconds}s timeout`
																	: ""}
															</Text>
															<code className="whitespace-pre-wrap break-all">
																{sanitizeUntrustedText(input.command)}
															</code>
															<Button
																size="sm"
																variant="outline"
																className="justify-self-start"
																disabled={
																	!client?.removeCommandRule ||
																	client.getSnapshot().connection.phase !==
																		"open"
																}
																onClick={() => client?.removeCommandRule?.(id)}
															>
																Remove rule
															</Button>
														</li>
													))}
												</ul>
											</CollapsibleDefaultContent>
										</Collapsible>
									) : null}
									{modelControl && (
										<>
											<span className="type-tedix-label text-kumo-subtle">
												Model
											</span>
											{modelControl}
										</>
									)}
								</PopoverContent>
							</PopoverRoot>
						) : null}
						{usage}
					</div>
					<div className="workspace-chat-composer-actions">
						{canDictate &&
						dictation.phase === "idle" &&
						disabledReason === null ? (
							<Tooltip>
								<TooltipTrigger
									render={
										<Button
											aria-label="Start dictation"
											onClick={() =>
												void dictation.start().catch(() => undefined)
											}
											size="icon-sm"
											type="button"
											variant="ghost"
										/>
									}
								>
									<Microphone aria-hidden />
								</TooltipTrigger>
								<TooltipContent>Dictate a message</TooltipContent>
							</Tooltip>
						) : null}
						{/* While the agent works and nothing is typed, the Send slot is
						    Stop. Typing turns it back into Send, which steers the turn. */}
						{onStop &&
						!draft.trim() &&
						selected.length === 0 &&
						dictation.phase === "idle" ? (
							<ComposerStopButton
								runId={workingTurnId ?? "working"}
								onStop={() => {
									if (workingTurnId) returnedMessages.stopped(workingTurnId);
									onStop();
								}}
								tooltip="Stop. Messages the agent has not read come back here."
							/>
						) : (
							<Tooltip>
								<TooltipTrigger
									render={
										<Button
											aria-label="Send"
											disabled={
												disabledReason !== null || uploads.busy || !draft.trim()
											}
											size="icon-sm"
											type="submit"
										/>
									}
								>
									<PaperPlaneRight aria-hidden />
								</TooltipTrigger>
								<TooltipContent>
									{onStop
										? "Send to the agent while it works (Enter). It reads this at its next step."
										: "Send (Enter). Shift+Enter adds a line."}
								</TooltipContent>
							</Tooltip>
						)}
					</div>
				</div>
			</div>
		</form>
	);
}
