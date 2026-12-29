import { useQueryClient } from "@tanstack/react-query";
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
				await osApi.workItems.addComment({
					id: itemId,
					body: text,
					requestOwnerUpdate: true,
					...(pickedMentions.length ? { pickedMentions } : {}),
					...(reply ? { metadata: { activityKind: "reply" } } : {}),
				});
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
