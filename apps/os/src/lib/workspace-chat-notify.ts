/**
 * After a person posts in a workspace chat, ask the server to notify the
 * people it concerns. The server looks the post up itself and decides who is
 * told; this only says who the text mentions.
 */

import { mentionedIds } from "@tedix/api-contract/utils/mentioned-people";
import { noteChatAsked } from "./workspace-toasts";

/** The activity feed trails a post by a moment. */
const FIRST_ATTEMPT_MS = 1_500;
const SECOND_ATTEMPT_MS = 5_000;

/** People named with an @ in the text; `people` maps a person's id to their name. */
export function mentionedPeople(
	text: string,
	people: Iterable<readonly [id: string, name: string]>,
): string[] {
	return mentionedIds(text, people);
}

export function notifyChatPosted(input: {
	workspaceId: string;
	conversationId: string;
	mentionedUserIds: string[];
}): void {
	// The reply to this post is announced if the person has moved on by then.
	noteChatAsked(input.workspaceId, input.conversationId);
	const attempt = (last: boolean) =>
		void import("./api")
			.then(({ osApi }) => osApi.workspaceUnread.notifyChat(input))
			// Notifying others is best effort; the post itself is already saved.
			.catch(() => undefined)
			.then((result) => {
				if (!last && (result === undefined || result.status === "pending"))
					setTimeout(() => attempt(true), SECOND_ATTEMPT_MS);
			});
	setTimeout(() => attempt(false), FIRST_ATTEMPT_MS);
}
