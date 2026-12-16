import { WarningCircle } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import {
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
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
import {
	appendVoiceTranscript,
	dictationSupported,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import { writeWorkspaceChatDraft } from "@/lib/workspace-chat-draft";
import { receiveWorkspaceChatDrafts } from "@/lib/workspace-chat-draft-handoff";
import { pastedFiles } from "./workspace-chat-attach";
import { composerPromptHistory } from "./composer-history";
import { DictationCapture } from "./composer-dictation";
import type { useComposerRecipients } from "./composer-toolbar";
import {
	composerReachableSkills,
	filterComposerSkills,
	insertSkillReference,
	removeSkillReference,
} from "@/lib/chat-skill-picker";
import { enterAddsLine, isImeComposing } from "@/lib/keyboard";
import {
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
} from "@/lib/query-options/skills";
import {
	WorkspaceChatCommandMenu,
	chatMentionMatches,
	insertChatMention,
	workspaceChatCommand,
} from "./workspace-chat-command-menu";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";

type Recipients = ReturnType<typeof useComposerRecipients>;
type SetDraft = (next: string | ((text: string) => string)) => void;

export function useComposerInputControls({
	canFocus,
	workspaceId,
	draftConversationId,
	textScope,
	setDraft,
	setDraftText,
}: {
	canFocus: boolean;
	workspaceId: string;
	draftConversationId: string | null;
	textScope: string;
	setDraft: SetDraft;
	setDraftText: SetDraft;
}) {
	const textarea = useRef<HTMLTextAreaElement | null>(null);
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
	return { textarea, canDictate, dictation };
}

export function ComposerInput({
	children,
	draft,
	setDraft,
	draftConversationId,
	state,
	historyPosition,
	historyCaret,
	textarea,
	fillRef,
	recipientPicker: { recipients, tediLabel, setPickedTediId },
	dictation,
	disabledReason,
	hasAttachments,
	uploadsBusy,
	addFiles,
	submit,
	label,
	busy,
	placeholder,
}: {
	children: ReactNode;
	recipientPicker: Pick<
		Recipients,
		"recipients" | "tediLabel" | "setPickedTediId"
	>;
	draft: string;
	setDraft: SetDraft;
	draftConversationId: string | null;
	state: WorkspaceChatState;
	historyPosition: RefObject<{ id: string; text: string } | null>;
	historyCaret: RefObject<number | null>;
	textarea: RefObject<HTMLTextAreaElement | null>;
	fillRef?: { current: ((text: string, append?: boolean) => boolean) | null };
	dictation: ReturnType<typeof useComposerDictation>;
	disabledReason: string | null;
	hasAttachments: boolean;
	uploadsBusy: boolean;
	addFiles: (files: File[]) => void;
	submit: () => void;
	label: string;
	busy: boolean;
	placeholder: string;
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
	useLayoutEffect(() => {
		const caret = historyCaret.current;
		if (caret === null) return;
		historyCaret.current = null;
		textarea.current?.setSelectionRange(caret, caret);
	});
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
			!hasAttachments &&
			!uploadsBusy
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
					addFiles(files);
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
		</>
	);
}
