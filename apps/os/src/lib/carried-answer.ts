import { WORKSPACE_AGENT } from "@/components/composer-recipients";
import {
	readWorkspaceChatDraft,
	writeWorkspaceChatDraft,
} from "./workspace-chat-draft";

/** An answer the person takes into a new private chat. */
export type CarriedAnswer = {
	id: string;
	text: string;
	/** Who replies in the new chat: a tedi, `null` for the workspace agent, absent for the person's usual choice. */
	tediId?: string | null;
};

/** `/chat` search fields naming where a new chat's quoted draft came from. */
export type CarriedAnswerSearch = {
	from?: string;
	answer?: string;
	recipient?: string;
};

export function carriedAnswerRecipient(
	recipient: string | undefined,
): { tediId: string | null } | undefined {
	return recipient === undefined
		? undefined
		: { tediId: recipient === WORKSPACE_AGENT ? null : recipient };
}

/** Each quoted answer has its own draft, apart from the ordinary new chat's. */
export function carriedAnswerDraftScope(
	account: string,
	workspaceId: string,
	from: string,
	answer: string,
): string {
	return `carry:${JSON.stringify([account, workspaceId, from, answer])}`;
}

/**
 * Saves the quoted answer as an unsent draft. An edited draft of the same
 * answer stays as it is. Returns false when this browser can't keep it.
 */
export function saveCarriedAnswerDraft(
	scope: string,
	from: string,
	text: string,
): boolean {
	if (readWorkspaceChatDraft(scope, null).trim()) return true;
	const quote = text
		.trim()
		.split(/\r?\n/)
		.map((line) => (line ? `> ${line}` : ">"))
		.join("\n");
	writeWorkspaceChatDraft(
		scope,
		null,
		`From [an earlier chat](/chat?conversation=${encodeURIComponent(from)}):\n\n${quote}\n\n`,
	);
	return readWorkspaceChatDraft(scope, null) !== "";
}
