import { useEffect, useRef } from "react";
import {
	appendVoiceTranscript,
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
	return { textarea, dictation };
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

/** A paste this large becomes a file, so it does not fill the message. */
export const LARGE_PASTE_BYTES = 32 * 1024;

export function largePasteFile(clipboard: DataTransfer): File | null {
	const text = clipboard.getData("text/plain");
	// A character takes at most three bytes, so short text is never encoded.
	if (text.length * 3 < LARGE_PASTE_BYTES) return null;
	const file = new File([text], "pasted-text.txt", { type: "text/plain" });
	return file.size >= LARGE_PASTE_BYTES ? file : null;
}
