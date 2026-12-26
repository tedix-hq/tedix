import {
	chatImportSections,
	readT3ThreadFile,
	shownT3Thread,
	t3ChatTranscripts,
} from "../integrations/t3-code/chat-import";
import type { ChatImportTranscript } from "../schemas/chat-import";
import { chatImportCandidate, chatImportHistory } from "./chat-import";
import { readLocalChat } from "./local-chat-import";

/**
 * One conversation of a parsed JSON export, or undefined for anything else.
 * `read` returns several transcripts when it is too long for one request:
 * linked chats, or with `oneChat` the requests that fill a single chat.
 */
export function chatExportEntry(value: unknown):
	| {
			title: string;
			updatedAt?: string;
			oneChat?: true;
			read: () => ChatImportTranscript[];
	  }
	| undefined {
	const thread = shownT3Thread(value);
	if (thread)
		return { title: thread.title, read: () => t3ChatTranscripts(thread) };
	const candidate = chatImportCandidate(value);
	return (
		candidate && {
			title: candidate.title,
			updatedAt: candidate.updatedAt,
			oneChat: true,
			read: () => chatImportSections(chatImportHistory(candidate)),
		}
	);
}

/** A session file with one JSON object per line. */
export function readSessionFile(source: string): {
	transcripts: ChatImportTranscript[];
	omitted: boolean;
} {
	const thread = readT3ThreadFile(source);
	if (thread) return { transcripts: t3ChatTranscripts(thread), omitted: false };
	const { transcript, omitted } = readLocalChat(source);
	return { transcripts: [transcript], omitted };
}
