import { useEffect, useRef, useState } from "react";
import {
	appendVoiceTranscript,
	dictationSupported,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import { writeWorkspaceChatDraft } from "@/lib/workspace-chat-draft";
import { receiveWorkspaceChatDrafts } from "@/lib/workspace-chat-draft-handoff";

export type SetDraft = (next: string | ((text: string) => string)) => void;
export type FillComposer = (next: Parameters<SetDraft>[0]) => boolean;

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
			const input = textarea.current;
			if (!input) return;
			// A restored draft starts with the caret at 0; typing continues it.
			if (input.selectionEnd === 0)
				input.setSelectionRange(input.value.length, input.value.length);
			input.focus({ preventScroll: true });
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

/**
 * The files a paste should attach. A clipboard that also holds plain text is
 * a text paste (a copied table cell carries a picture of itself too).
 */
export function pastedFiles(clipboard: DataTransfer): File[] {
	const files = Array.from(clipboard.files);
	if (files.length === 0 || clipboard.getData("text/plain")) return [];
	return files;
}
