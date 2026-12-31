import { WarningCircle } from "@phosphor-icons/react";
import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { parseSkillReferences } from "@tedix/api-contract/utils/skill-reference";
import { ChatSkillPills } from "@/components/chat-skill-picker";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Textarea } from "@/components/kumo/textarea";
import { Button } from "@/components/kumo/button";

import { whenIdle } from "@/lib/when-idle";
import type { useComposerDictation } from "@/lib/use-composer-dictation";
import { canvasOutputsQueryOptions } from "@/lib/query-options/workspaces";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import { fileIcon } from "./output-workshop";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import type { ComposerEditorProps } from "./composer-editor";
import {
	type ComposerField,
	type FillComposer,
	type SetDraft,
	largePasteFile,
	pastedFiles,
} from "./composer-input-controls";
import type { ComposerPrompt } from "./composer-history";
import { DictationCapture } from "./composer-dictation";
import {
	composerReachableSkills,
	filterComposerSkills,
	insertSkillReference,
	removeSkillReference,
} from "@/lib/chat-skill-picker";
import {
	enterAddsLine,
	hasOpenShortcutOverlay,
	isImeComposing,
} from "@/lib/keyboard";
import {
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
	skillDetailQueryOptions,
} from "@/lib/query-options/skills";
import { osQuery } from "@/lib/os-query-options";
import { pastedChatLink } from "@/lib/chat-links";
import { errorMessage } from "@/lib/orpc-error";
import { toast } from "@/components/kumo/toast";
import type { DraggedChat } from "./chat-group-section";
import {
	type ChatMentionChoice,
	WorkspaceChatCommandMenu,
	chatMentionMatches,
	insertChatMention,
	workspaceChatCommand,
} from "./workspace-chat-command-menu";

const MENTION_LABELS = {
	tedi: "Tedi",
	person: "Person",
	project: "Project",
	model: "Model",
	file: "File",
};
const NO_COMMANDS: readonly { name: string; description: string }[] = [];

function MentionFileIcon({
	title,
	kind,
}: {
	title: string;
	kind: OsOutputKind;
}) {
	const Icon = fileIcon(title, kind);
	return <Icon aria-hidden size={14} className="shrink-0 self-center" />;
}

type ComposerKeyEvent = Pick<
	ReactKeyboardEvent,
	| "key"
	| "shiftKey"
	| "altKey"
	| "ctrlKey"
	| "metaKey"
	| "repeat"
	| "nativeEvent"
	| "preventDefault"
	| "stopPropagation"
> & { currentTarget: ComposerField };

type Editor = (props: ComposerEditorProps) => ReactNode;
let loadedEditor: Editor | null = null;

/**
 * The formatted editor, fetched when the first chat opens. Until it arrives,
 * and if it cannot, the plain field takes the message.
 *
 * The browser drops undo and a half-composed character with the plain field.
 * So the field stays while it holds what the person typed last; sending, or
 * any other change to the draft, lets the editor take over.
 */
function useComposerEditor(
	wanted: boolean,
	textarea: RefObject<ComposerField | null>,
	draft: string,
) {
	const takeover = useRef<ComposerEditorProps["takeover"]>(null);
	const typed = useRef<string | null>(null);
	const [composing, setComposing] = useState(false);
	const [loaded, setLoaded] = useState<Editor | null>(() => loadedEditor);
	const [editor, setEditor] = useState<Editor | null>(() => loadedEditor);
	useEffect(() => {
		if (!wanted || loaded) return;
		let current = true;
		// The page is still starting: the field takes letters sooner if the
		// editor waits for the first quiet moment.
		const cancel = whenIdle(() => {
			void import("./composer-editor").then(
				(module) => {
					loadedEditor = module.ComposerEditor;
					if (current) setLoaded(() => module.ComposerEditor);
				},
				() => undefined,
			);
		});
		return () => {
			current = false;
			cancel();
		};
	}, [wanted, loaded]);
	// A layout effect swaps before the next key can reach the plain field.
	useLayoutEffect(() => {
		if (!loaded || editor || composing || typed.current === draft) return;
		const field = textarea.current;
		takeover.current =
			field && document.activeElement === field
				? { from: field.selectionStart, to: field.selectionEnd }
				: null;
		setEditor(() => loaded);
	}, [loaded, editor, composing, draft, textarea]);
	return {
		Editor: wanted ? editor : null,
		takeover: takeover.current,
		typed,
		setComposing,
	};
}

/**
 * Where the caret was in each unsent text, so returning to a chat keeps the
 * place instead of jumping to the end.
 */
const caretPlaces = new Map<string, readonly [number, number]>();

function rememberCaret(field: ComposerField) {
	const { value, selectionStart, selectionEnd } = field;
	caretPlaces.delete(value);
	if (!value) return;
	caretPlaces.set(value, [selectionStart, selectionEnd]);
	const [oldest] = caretPlaces.keys();
	if (caretPlaces.size > 20) caretPlaces.delete(oldest!);
}

export function ComposerInput({
	formatting = false,
	children,
	commands = NO_COMMANDS,
	draft,
	setDraft,
	promptHistory,
	textarea,
	fillRef,
	mentions,
	dictation,
	disabledReason,
	disabledNotice,
	readOnly = false,
	hasAttachments,
	uploadsBusy,
	addFiles,
	submit,
	label,
	placeholder,
	suggestion,
	onStash,
	onEditFollowUp,
	onSendFollowUp,
	addChatsRef,
}: {
	/** Takes chats dropped on the message box and mentions them. */
	addChatsRef?: { current: ((chats: readonly DraggedChat[]) => void) | null };
	/** Markdown is formatted as it is typed. */
	formatting?: boolean;
	/** Shown above the field: the files and what else goes with the message. */
	children?: ReactNode;
	/** The chat's own controls, offered first for a `/` that starts the message. */
	commands?: readonly { name: string; description: string }[];
	/** Who `@` offers. Without `people` it lists tedis only. */
	mentions: {
		tedis: readonly { id: string; name: string }[];
		label?: (tedi: { id: string; name: string }) => string;
		people: boolean;
		onPickTedi: (tediId: string) => void;
		/** `@` also finds the person's other chats. */
		chats?: {
			/** The open chat, which is not offered. */
			currentId: string | null;
			/** Remembers the pick; returns the name to write after `@`. */
			onPick: (chat: ChatMentionChoice) => string;
		};
		/** `@` also finds the workspace's files. */
		files?: {
			workspaceId: string;
			/** Attaches the file; false when the message has no room for it. */
			onPick: (file: { id: string; name: string }) => boolean;
		};
		/** `@` also finds projects and the models this chat offers. */
		named?: {
			models: readonly { id: string; name: string }[];
			/** Remembers the pick; returns the name to write after `@`. */
			onPick: (
				kind: "project" | "model",
				item: { id: string; name: string },
			) => string;
		};
	};
	draft: string;
	setDraft: SetDraft;
	/** The person's earlier messages, oldest first, for Arrow Up. */
	promptHistory: () => readonly ComposerPrompt[];
	textarea: RefObject<ComposerField | null>;
	fillRef?: { current: FillComposer | null };
	dictation: ReturnType<typeof useComposerDictation>;
	disabledReason: string | null;
	/** Visible explanation in place of the field's disabled placeholder. */
	disabledNotice?: ReactNode;
	/** The text cannot change while a message is on its way; focus stays. */
	readOnly?: boolean;
	hasAttachments: boolean;
	uploadsBusy: boolean;
	addFiles: (files: File[]) => void;
	/** `alternate`: Cmd/Ctrl+Enter, the other way to send while the agent works. */
	submit: (alternate?: boolean) => void;
	label: string;
	placeholder: string;
	/** A predicted next message, offered while the box is empty. */
	suggestion?: { text: string; dismiss: () => void } | null;
	/** Cmd or Ctrl+S. */
	onStash?: () => void;
	onEditFollowUp?: () => boolean;
	onSendFollowUp?: () => boolean;
}) {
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
	const historyPosition = useRef<ComposerPrompt | null>(null);
	const historyCaret = useRef<number | null>(null);
	/** Set by Cmd or Ctrl+Shift+V: the paste that follows stays in the text. */
	const inlinePasteUntil = useRef(0);
	const pastesInline = useRef(false);
	const offered = draft === "" && disabledReason === null ? suggestion : null;
	const acceptSuggestion = () => {
		if (!offered) return;
		historyCaret.current = offered.text.length;
		setDraft(offered.text);
		textarea.current?.focus();
	};
	const { Editor, takeover, typed, setComposing } = useComposerEditor(
		formatting,
		textarea,
		draft,
	);
	const fieldRef = useCallback(
		(field: ComposerField | null) => {
			textarea.current = field;
		},
		[textarea],
	);
	// Opening the keyboard can shrink a full draft without a new input event.
	// Keep the last line visible only if the reader was already at the bottom.
	useLayoutEffect(() => {
		const field = textarea.current;
		// The editor keeps its own caret in view.
		if (!(field instanceof HTMLTextAreaElement)) return;
		if (typeof ResizeObserver === "undefined") return;
		// The observer reports the first height itself; reading it here would
		// make the browser lay out the whole page first.
		let previous = 0;
		const observer = new ResizeObserver(() => {
			const height = field.clientHeight;
			if (
				height < previous &&
				field.selectionStart === field.value.length &&
				field.scrollTop + previous >= field.scrollHeight - 2
			)
				field.scrollTop = field.scrollHeight;
			previous = height;
		});
		observer.observe(field);
		return () => observer.disconnect();
	}, [textarea, Editor]);
	useLayoutEffect(() => {
		// Sending, or another conversation's draft, ends the walk through history.
		if (historyPosition.current?.text !== draft) historyPosition.current = null;
		const caret = historyCaret.current;
		if (caret === null) return;
		historyCaret.current = null;
		textarea.current?.setSelectionRange(caret, caret);
	});
	useEffect(() => {
		if (!fillRef) return;
		fillRef.current = (next) => {
			const input = textarea.current;
			if (!input || input.disabled || input.hidden) return false;
			historyPosition.current = null;
			setCommandDismissed(false);
			setDraft(next);
			input.focus({ preventScroll: true });
			return true;
		};
		return () => {
			fillRef.current = null;
		};
	});
	const caret = selection.draft === draft ? selection.caret : draft.length;
	const command =
		caret !== null && disabledReason === null && dictation.phase === "idle"
			? workspaceChatCommand(draft, caret)
			: null;
	const skillTrigger =
		command && command.kind !== "mention" ? command.query : null;
	const commandListId = useId();
	const queryClient = useQueryClient();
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
	const chatCommands =
		skillTrigger !== null && command?.start === 0 && draft[0] === "/"
			? commands.filter(({ name }) => name.startsWith(skillTrigger))
			: [];
	const mentionPeople = useChatMentionPeople(
		mentions.people && command?.kind === "mention" && !commandDismissed,
	);
	const recentChats = useQuery({
		...osQuery.workspaceUnread.recentChats.queryOptions({
			input: { limit: 100 },
		}),
		enabled:
			mentions.chats !== undefined &&
			command?.kind === "mention" &&
			!commandDismissed,
		staleTime: 30_000,
		retry: false,
	});
	const mentionChats =
		command?.kind === "mention" && mentions.chats
			? (recentChats.data?.chats ?? [])
					.filter((chat) => chat.conversationId !== mentions.chats?.currentId)
					.map((chat) => ({
						id: chat.conversationId,
						name: chat.title ?? "Untitled chat",
						workspaceId: chat.workspaceId,
						workspaceName: chat.workspaceName,
					}))
			: [];
	const projects = useQuery({
		...osQuery.projects.list.queryOptions({
			input: {
				limit: 10,
				status: "active",
				...(command?.kind === "mention" && command.query
					? { search: command.query }
					: {}),
			},
		}),
		enabled:
			mentions.named !== undefined &&
			command?.kind === "mention" &&
			!commandDismissed,
		placeholderData: keepPreviousData,
		staleTime: 30_000,
		retry: false,
	});
	const files = useQuery({
		...canvasOutputsQueryOptions(mentions.files?.workspaceId ?? ""),
		enabled:
			mentions.files !== undefined &&
			command?.kind === "mention" &&
			!commandDismissed,
		staleTime: 30_000,
		retry: false,
	});
	const mentionMatches =
		command?.kind === "mention"
			? chatMentionMatches(
					command.query,
					mentions.tedis,
					mentions.people ? mentionPeople : [],
					mentionChats,
					mentions.named ? projects.data?.data : [],
					mentions.named?.models,
					mentions.files
						? files.data?.items
								.filter((file) => file.status === "active")
								.map(({ id, title, kind, folderPath, updatedAt }) => ({
									id,
									name: title,
									kind,
									folderPath,
									updatedAt,
								}))
						: [],
				)
			: [];
	const commandItems =
		command?.kind === "mention"
			? mentionMatches.map((recipient) => ({
					id: `${recipient.kind}:${recipient.id}`,
					title:
						recipient.kind === "tedi"
							? (mentions.label?.(recipient) ?? recipient.name)
							: recipient.name,
					detail:
						recipient.kind === "chat"
							? `Chat · ${recipient.workspaceName}`
							: recipient.kind === "file" && recipient.folderPath
								? `File · ${recipient.folderPath}`
								: MENTION_LABELS[recipient.kind],
					icon:
						recipient.kind === "file" ? (
							<MentionFileIcon
								title={recipient.name}
								kind={recipient.fileKind}
							/>
						) : undefined,
				}))
			: [
					...chatCommands.map(({ name, description }) => ({
						id: `command:${name}`,
						title: `/${name}`,
						summary: description,
					})),
					...skillMatches.map((skill) => ({ ...skill, detail: skill.slug })),
				];
	const commandLoading =
		skillTrigger !== null &&
		skillCatalog.isPending &&
		chatCommands.length === 0;
	const commandError =
		skillTrigger !== null && skillCatalog.isError && chatCommands.length === 0;
	const commandOpen =
		command !== null &&
		!commandDismissed &&
		(commandLoading || commandError || commandItems.length > 0);
	// `/` text can be a whole message, so its list starts without a choice.
	const picksFirst =
		command !== null &&
		(command.kind === "mention" ||
			(draft[command.start] !== "/" && command.query !== ""));
	const activeCommandIndex = Math.min(
		picksFirst ? Math.max(0, commandIndex) : commandIndex,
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
	/** Replaces part of the draft and puts the caret after what was written. */
	const write = (from: number, to: number, text: string) => {
		const next = draft.slice(0, from) + text + draft.slice(to);
		historyCaret.current = from + text.length;
		setSelection({ draft: next, caret: from + text.length });
		setDraft(next);
		textarea.current?.focus();
	};
	const latestWrite = useRef(write);
	latestWrite.current = write;
	/** `:skill`: the skill's instructions, to change before sending. */
	const writeSkill = async (
		skill: { id: string; title: string },
		start: number,
	) => {
		const typed = draft;
		try {
			const { entry } = await queryClient.fetchQuery(
				skillDetailQueryOptions(skill.id),
			);
			const text = (entry?.content ?? "")
				.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
				.trim();
			// What was typed meanwhile stays as it is.
			if (textarea.current?.value !== typed) return;
			if (text) latestWrite.current(start, command?.end ?? start, text);
			else toast.error(`${skill.title} has no instructions to insert.`);
		} catch (error) {
			toast.error(errorMessage(error, `${skill.title} could not be read.`));
		}
	};
	const mentionChatsAtCaret = (chats: readonly DraggedChat[]) => {
		const picked = chats.filter(
			({ conversationId }) => conversationId !== mentions.chats?.currentId,
		);
		const field = textarea.current;
		if (!mentions.chats || !field || !picked.length || readOnly) return;
		const names = picked.map(
			({ conversationId: id, workspaceId, title }) =>
				`@${mentions.chats!.onPick({ id, name: title, workspaceId, workspaceName: "" })}`,
		);
		const { selectionStart, selectionEnd } = field;
		const space = /\S$/.test(draft.slice(0, selectionStart)) ? " " : "";
		write(selectionStart, selectionEnd, `${space}${names.join(" ")} `);
	};
	const latestMention = useRef(mentionChatsAtCaret);
	latestMention.current = mentionChatsAtCaret;
	useEffect(() => {
		if (!addChatsRef) return;
		addChatsRef.current = (chats) => latestMention.current(chats);
		return () => {
			addChatsRef.current = null;
		};
	}, [addChatsRef]);
	/** A pasted chat link becomes a mention of that chat. */
	const takesPaste = (clipboard: DataTransfer) => {
		const chat =
			pastesInline.current || !mentions.chats
				? null
				: pastedChatLink(clipboard.getData("text/plain"));
		if (!chat || chat.conversationId === mentions.chats?.currentId)
			return false;
		void queryClient
			.fetchQuery({
				...osQuery.workspaceUnread.recentChats.queryOptions({
					input: { limit: 100 },
				}),
				staleTime: 30_000,
			})
			.catch(() => null)
			.then((recent) => {
				const title = recent?.chats.find(
					(item) => item.conversationId === chat.conversationId,
				)?.title;
				latestMention.current([{ ...chat, title: title ?? "Chat" }]);
			});
		return true;
	};
	const confirmCommand = (index: number) => {
		if (!command) return;
		if (command.kind === "mention") {
			const recipient = mentionMatches[index];
			if (!recipient) return;
			if (recipient.kind === "file" && !mentions.files?.onPick(recipient)) {
				// The message box says that no more files fit.
				setCommandDismissed(true);
				textarea.current?.focus();
				return;
			}
			const { draft: nextDraft, caret: nextCaret } = insertChatMention(
				draft,
				command,
				recipient.kind === "chat" && mentions.chats
					? mentions.chats.onPick(recipient)
					: (recipient.kind === "project" || recipient.kind === "model") &&
						  mentions.named
						? mentions.named.onPick(recipient.kind, recipient)
						: recipient.name,
				// The file is attached. Its name stays plain, so a file called after
				// a person or a tedi neither notifies nor addresses them.
				recipient.kind === "file" ? "" : "@",
			);
			historyCaret.current = nextCaret;
			setSelection({ draft: nextDraft, caret: nextCaret });
			setDraft(nextDraft);
			if (recipient.kind === "tedi") mentions.onPickTedi(recipient.id);
		} else if (index < chatCommands.length) {
			const inserted = `/${chatCommands[index]!.name} `;
			const nextDraft = inserted + draft.slice(command.end);
			historyCaret.current = inserted.length;
			setSelection({ draft: nextDraft, caret: inserted.length });
			setDraft(nextDraft);
		} else {
			const before = draft.slice(0, command.start);
			const after = draft.slice(command.end);
			const skill = skillMatches[index - chatCommands.length];
			if (!skill) return;
			if (command.kind === "expand") void writeSkill(skill, command.start);
			else setDraft(insertSkillReference(before + after, skill.slug));
		}
		setCommandDismissed(true);
		setCommandIndex(-1);
		textarea.current?.focus();
	};
	const onKeyDown = (event: ComposerKeyEvent) => {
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
				(event.key === "Enter" || (event.key === "Tab" && picksFirst))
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
		const mod = event.metaKey || event.ctrlKey;
		const key = event.key.toLowerCase();
		if (mod && event.shiftKey && key === "v")
			inlinePasteUntil.current = Date.now() + 1_000;
		if (onStash && mod && !event.shiftKey && !event.altKey && key === "s") {
			event.preventDefault();
			if (!event.repeat && dictation.phase === "idle" && !readOnly) onStash();
			return;
		}
		if (
			!commandOpen &&
			!isImeComposing(event) &&
			!event.repeat &&
			!readOnly &&
			disabledReason === null &&
			dictation.phase === "idle"
		) {
			if (
				onEditFollowUp &&
				event.key === "ArrowUp" &&
				event.altKey &&
				!mod &&
				!event.shiftKey &&
				draft === "" &&
				!hasAttachments &&
				!uploadsBusy &&
				!hasOpenShortcutOverlay() &&
				onEditFollowUp()
			) {
				event.preventDefault();
				return;
			}
			if (
				onSendFollowUp &&
				event.key === "Enter" &&
				event.metaKey !== event.ctrlKey &&
				event.shiftKey &&
				!event.altKey &&
				!hasOpenShortcutOverlay() &&
				onSendFollowUp()
			) {
				event.preventDefault();
				return;
			}
		}
		if (
			offered &&
			!commandOpen &&
			!mod &&
			!event.shiftKey &&
			!event.altKey &&
			!isImeComposing(event)
		) {
			if (event.key === "Tab" || event.key === "ArrowRight") {
				event.preventDefault();
				acceptSuggestion();
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				offered.dismiss();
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
			!hasAttachments &&
			!uploadsBusy &&
			!readOnly
		) {
			const edge = backward ? 0 : draft.length;
			const { selectionStart, selectionEnd } = event.currentTarget;
			if (selectionStart === edge && selectionEnd === edge) {
				const recalled = historyPosition.current;
				if (draft === "" || recalled?.text === draft) {
					const entries = promptHistory();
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
			!isImeComposing(event) &&
			!enterAddsLine(event) &&
			(event.metaKey ||
				event.ctrlKey ||
				!event.currentTarget.enterStaysInEditor?.())
		) {
			const modified = event.metaKey || event.ctrlKey;
			// Where Return adds a line, Cmd/Ctrl+Return is the ordinary send,
			// so adding Shift is the other way.
			const touch = enterAddsLine({
				key: "Enter",
				metaKey: false,
				ctrlKey: false,
			});
			const alternate = modified && (!touch || event.shiftKey);
			if (event.shiftKey && !(touch && modified)) return;
			event.preventDefault();
			// A held key repeats Enter; only the first press sends.
			if (!event.repeat) submit(alternate);
		}
	};
	// A draft that was not typed here, as after a switch of chat.
	const typedDraft = useRef<string | null>(null);
	useLayoutEffect(() => {
		if (typedDraft.current === draft || historyPosition.current) return;
		const place = caretPlaces.get(draft);
		if (place) textarea.current?.setSelectionRange(...place);
	}, [draft]);
	const changed = (input: ComposerField) => {
		rememberCaret(input);
		typedDraft.current = input.value;
		historyPosition.current = null;
		setSelection({ draft: input.value, caret: input.selectionStart });
		setCommandDismissed(false);
		setCommandIndex(-1);
		setDraft(input.value);
	};
	const selected = (input: ComposerField) => {
		rememberCaret(input);
		const next =
			input.selectionStart === input.selectionEnd ? input.selectionStart : null;
		if (next === caret && input.value === draft) return;
		setSelection({ draft: input.value, caret: next });
		setCommandDismissed(false);
		setCommandIndex(-1);
	};
	const blurred = (next: EventTarget | null) => {
		if (
			!(next instanceof Element) ||
			!next.closest("[data-workspace-chat-command-menu]")
		)
			setCommandDismissed(true);
	};
	const fieldAttributes = {
		"data-workspace-chat-input": "",
		"aria-label": label,
		"aria-autocomplete": "list" as const,
		...(commandOpen && commandItems.length
			? { "aria-controls": commandListId }
			: {}),
		...(commandOpen && activeCommandIndex >= 0
			? {
					"aria-activedescendant": `${commandListId}-option-${activeCommandIndex}`,
				}
			: {}),
	};
	const shownPlaceholder = disabledNotice
		? ""
		: (disabledReason ?? offered?.text ?? placeholder);
	const filesFromPaste = (clipboard: DataTransfer) => {
		const inline = Date.now() < inlinePasteUntil.current;
		inlinePasteUntil.current = 0;
		pastesInline.current = inline;
		const files = pastedFiles(clipboard);
		if (files.length || inline || readOnly) return files;
		const file = largePasteFile(clipboard);
		return file ? [file] : [];
	};

	return (
		<>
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
					label={chatCommands.length ? "Commands and skills" : undefined}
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
			{children}
			{disabledNotice}
			{dictation.error ? (
				<Alert variant="destructive">
					<WarningCircle aria-hidden />
					<AlertDescription>{dictation.error}</AlertDescription>
				</Alert>
			) : null}
			{dictation.phase !== "idle" ? (
				<DictationCapture dictation={dictation} className="px-0" />
			) : null}
			{Editor ? (
				<Editor
					value={draft}
					fieldRef={fieldRef}
					takeover={takeover}
					attributes={{
						...fieldAttributes,
						"aria-placeholder": shownPlaceholder,
						"aria-readonly": String(readOnly),
						role: "textbox",
					}}
					disabled={disabledReason !== null}
					readOnly={readOnly}
					hidden={dictation.phase !== "idle"}
					onChange={changed}
					onSelect={selected}
					onBlur={blurred}
					onKeyDown={(event, field) =>
						onKeyDown({
							key: event.key,
							shiftKey: event.shiftKey,
							altKey: event.altKey,
							ctrlKey: event.ctrlKey,
							metaKey: event.metaKey,
							repeat: event.repeat,
							nativeEvent: event,
							preventDefault: () => event.preventDefault(),
							stopPropagation: () => event.stopPropagation(),
							currentTarget: field,
						})
					}
					onFiles={addFiles}
					pastedFiles={filesFromPaste}
					takesPaste={takesPaste}
					onScroll={setComposerScrollTop}
				/>
			) : (
				<Textarea
					{...fieldAttributes}
					className="workspace-chat-composer-input"
					disabled={disabledReason !== null}
					readOnly={readOnly}
					onChange={(event) => {
						typed.current = event.currentTarget.value;
						changed(event.currentTarget);
					}}
					onCompositionStart={() => setComposing(true)}
					onCompositionEnd={() => setComposing(false)}
					onSelect={(event) => selected(event.currentTarget)}
					onBlur={(event) => blurred(event.relatedTarget)}
					onKeyDown={onKeyDown}
					onScroll={(event) =>
						setComposerScrollTop(event.currentTarget.scrollTop)
					}
					onPaste={(event) => {
						const files = filesFromPaste(event.clipboardData);
						if (files.length === 0) {
							if (takesPaste(event.clipboardData)) event.preventDefault();
							return;
						}
						event.preventDefault();
						addFiles(files);
					}}
					placeholder={shownPlaceholder}
					ref={fieldRef}
					rows={1}
					value={draft}
					hidden={dictation.phase !== "idle"}
				/>
			)}
			{offered && dictation.phase === "idle" ? (
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="sr-only focus:not-sr-only coarse:not-sr-only justify-self-start self-start text-kumo-subtle"
					aria-label={`Use suggested message: ${offered.text}`}
					onClick={acceptSuggestion}
				>
					Use suggestion
				</Button>
			) : null}
		</>
	);
}
