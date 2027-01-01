import { useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { CommentComposer } from "@/components/comment-composer";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";
import { usePickedTaskFiles } from "@/lib/use-picked-task-files";
import { germanCopy } from "@/shared/os-copy-de";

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
	const attempt = useRef({ sent: "", key: "" });
	const files = usePickedTaskFiles();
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
			files={files}
			post={async ({ text, pickedMentions }) => {
				const uploaded = await files.uploadTo(itemId);
				if (uploaded.failed.length)
					throw new Error(
						germanCopy(
							`${uploaded.failed.join(", ")} could not be uploaded. Try again, or remove the file.`,
							`${uploaded.failed.join(", ")} konnte nicht hochgeladen werden. Versuche es erneut oder entferne die Datei.`,
						),
					);
				const fileIds = uploaded.files.map(({ fileId }) => fileId);
				const sent = JSON.stringify([text, fileIds]);
				if (attempt.current.sent !== sent)
					attempt.current = { sent, key: crypto.randomUUID() };
				await osApi.workItems.addComment({
					id: itemId,
					body: text,
					idempotencyKey: attempt.current.key,
					requestOwnerUpdate: true,
					...(fileIds.length ? { fileIds } : {}),
					...(pickedMentions.length ? { pickedMentions } : {}),
					...(reply ? { metadata: { activityKind: "reply" } } : {}),
				});
				attempt.current = { sent: "", key: "" };
				files.clear();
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
