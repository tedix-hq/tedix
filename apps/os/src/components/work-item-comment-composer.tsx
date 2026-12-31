import { useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { CommentComposer } from "@/components/comment-composer";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";

export function WorkItemCommentComposer({
	itemId,
	onPosted,
	reply = false,
}: {
	itemId: string;
	onPosted?: () => void;
	reply?: boolean;
}) {
	const client = useQueryClient();
	// The answer can be lost after the comment was saved. The browser or the
	// person then sends it again, and the key keeps that from posting it twice.
	const attempt = useRef({ text: "", key: "" });
	return (
		<CommentComposer
			draftKey={`tedix.work-comment.draft.${itemId}`}
			label={onPosted ? "Your update" : "Add a comment"}
			placeholder={
				reply ? "Add a comment…" : "Share an update or ask a question"
			}
			submitLabel={onPosted && !reply ? "Post update" : "Post comment"}
			reply={reply}
			refocus={!onPosted}
			post={async ({ text, pickedMentions }) => {
				if (attempt.current.text !== text)
					attempt.current = { text, key: crypto.randomUUID() };
				await osApi.workItems.addComment({
					id: itemId,
					body: text,
					idempotencyKey: attempt.current.key,
					requestOwnerUpdate: true,
					...(pickedMentions.length ? { pickedMentions } : {}),
					...(reply ? { metadata: { activityKind: "reply" } } : {}),
				});
				attempt.current = { text: "", key: "" };
				// The comment is posted; a list that cannot refresh is no failure.
				await Promise.allSettled([
					client.invalidateQueries({
						queryKey: workItemDetailQueryOptions(itemId).queryKey,
					}),
					client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
				]);
				onPosted?.();
			}}
		/>
	);
}
