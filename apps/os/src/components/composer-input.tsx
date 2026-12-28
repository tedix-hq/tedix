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
import { Button } from "@/components/kumo/button";
import { Kbd } from "@/components/kumo/kbd";
import type { useComposerDictation } from "@/lib/use-composer-dictation";
import { useChatMentionPeople } from "@/lib/use-chat-mention-people";
import {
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

export function ComposerInput({
	children,
	draft,
	setDraft,
	promptHistory,
	textarea,
	fillRef,
	mentions,
	dictation,
	disabledReason,
	readOnly = false,
	hasAttachments,
	uploadsBusy,
	addFiles,
	submit,
	label,
	busy,
	placeholder,
	suggestion,
	onStash,
}: {
	/** Shown above the field: the files and what else goes with the message. */
	children?: ReactNode;
	/** Who `@` offers. Without `people` it lists tedis only. */
	mentions: {
		tedis: readonly { id: string; name: string }[];
		label?: (tedi: { id: string; name: string }) => string;
		people: boolean;
		onPickTedi: (tediId: string) => void;
	};
	draft: string;
	setDraft: SetDraft;
	/** The person's earlier messages, oldest first, for Arrow Up. */
	promptHistory: () => readonly ComposerPrompt[];
	textarea: RefObject<HTMLTextAreaElement | null>;
	fillRef?: { current: FillComposer | null };
	dictation: ReturnType<typeof useComposerDictation>;
	disabledReason: string | null;
	/** The text cannot change while a message is on its way; focus stays. */
	readOnly?: boolean;
	hasAttachments: boolean;
	uploadsBusy: boolean;
	addFiles: (files: File[]) => void;
	submit: () => void;
	label: string;
	busy: boolean;
	placeholder: string;
	/** A predicted next message, offered while the box is empty. */
	suggestion?: { text: string; dismiss: () => void } | null;
	/** Cmd or Ctrl+S. */
	onStash?: () => void;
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
	const offered = draft === "" && disabledReason === null ? suggestion : null;
	const acceptSuggestion = () => {
		if (!offered) return;
		historyCaret.current = offered.text.length;
		setDraft(offered.text);
		textarea.current?.focus();
	};
	// Opening the keyboard can shrink a full draft without a new input event.
	// Keep the last line visible only if the reader was already at the bottom.
	useLayoutEffect(() => {
		const field = textarea.current;
		if (!field || typeof ResizeObserver === "undefined") return;
		let previous = field.clientHeight;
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
	}, [textarea]);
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
		mentions.people && command?.kind === "mention" && !commandDismissed,
	);
	const mentionMatches =
		command?.kind === "mention"
			? chatMentionMatches(
					command.query,
					mentions.tedis,
					mentions.people ? mentionPeople : [],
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
			if (recipient.kind === "tedi") mentions.onPickTedi(recipient.id);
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
				readOnly={readOnly}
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
					const inline = Date.now() < inlinePasteUntil.current;
					inlinePasteUntil.current = 0;
					let files = pastedFiles(event.clipboardData);
					if (files.length === 0 && !inline && !readOnly) {
						const file = largePasteFile(event.clipboardData);
						if (file) files = [file];
					}
					if (files.length === 0) return;
					event.preventDefault();
					addFiles(files);
				}}
				placeholder={
					disabledReason ??
					offered?.text ??
					(busy ? "Queue a follow-up in this chat…" : placeholder)
				}
				ref={textarea}
				rows={1}
				value={draft}
				hidden={dictation.phase !== "idle"}
			/>
			{offered && dictation.phase === "idle" ? (
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="justify-self-start self-start text-kumo-subtle"
					aria-label={`Use suggested message: ${offered.text}`}
					onClick={acceptSuggestion}
				>
					<Kbd>Tab</Kbd> to use the suggestion
				</Button>
			) : null}
		</>
	);
}
