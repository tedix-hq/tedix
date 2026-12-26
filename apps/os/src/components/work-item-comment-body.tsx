import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteTime } from "@/lib/time";
import { osQuery } from "@/lib/os-query-options";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";

/** When the author last changed a comment, if they did. */
export function commentEditedAt(
	metadata: Record<string, unknown> | null,
): string | null {
	const edited = metadata?.editedAt;
	return typeof edited === "string" ? edited : null;
}

/**
 * One comment's body with the author's own controls: edit in place, and
 * delete after a second click. Everyone sees the "edited" marker.
 */
export function WorkItemCommentBody({
	itemId,
	commentId,
	body,
	editedAt,
	own,
	children,
}: {
	itemId: string;
	commentId: string;
	body: string;
	editedAt: string | null;
	own: boolean;
	children: ReactNode;
}) {
	const client = useQueryClient();
	const [editing, setEditing] = useState(false);
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [draft, setDraft] = useState(body);
	const refresh = async () => {
		await Promise.all([
			client.invalidateQueries({
				queryKey: workItemDetailQueryOptions(itemId).queryKey,
			}),
			client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
		]);
	};
	const save = useMutation({
		mutationFn: (text: string) =>
			osApi.workItems.editComment({ id: itemId, commentId, body: text }),
		onSuccess: async () => {
			await refresh();
			setEditing(false);
		},
	});
	const remove = useMutation({
		mutationFn: () => osApi.workItems.deleteComment({ id: itemId, commentId }),
		onSuccess: refresh,
	});
	const error = save.error ?? remove.error;
	if (editing)
		return (
			<form
				className="grid gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					const text = draft.trim();
					if (text && !save.isPending) save.mutate(text);
				}}
			>
				<Textarea
					aria-label="Edit your comment"
					value={draft}
					maxLength={10000}
					disabled={save.isPending}
					onChange={(event) => setDraft(event.target.value)}
				/>
				{error ? (
					<div role="alert">
						<Text role="label" tone="error">
							{errorMessage(error)}
						</Text>
					</div>
				) : null}
				<div className="flex gap-2">
					<Button
						type="submit"
						size="sm"
						loading={save.isPending}
						disabled={!draft.trim() || draft.trim() === body}
					>
						Save
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={save.isPending}
						onClick={() => {
							save.reset();
							remove.reset();
							setEditing(false);
						}}
					>
						Cancel
					</Button>
				</div>
			</form>
		);
	return (
		<>
			{children}
			{editedAt ? (
				<Text
					as="span"
					role="caption"
					tone="secondary"
					title={`Edited ${absoluteTime(editedAt)}`}
				>
					(edited)
				</Text>
			) : null}
			{error ? (
				<div role="alert">
					<Text role="label" tone="error">
						{errorMessage(error)}
					</Text>
				</div>
			) : null}
			{own ? (
				<div className="-ms-1.5 flex gap-1">
					{confirmingDelete ? (
						<>
							<Button
								type="button"
								size="xs"
								variant="destructive"
								loading={remove.isPending}
								onClick={() => remove.mutate()}
							>
								Delete comment
							</Button>
							<Button
								type="button"
								size="xs"
								variant="ghost"
								disabled={remove.isPending}
								onClick={() => setConfirmingDelete(false)}
							>
								Keep
							</Button>
						</>
					) : (
						<>
							<Button
								type="button"
								size="xs"
								variant="ghost"
								onClick={() => {
									save.reset();
									remove.reset();
									setDraft(body);
									setEditing(true);
								}}
							>
								Edit
							</Button>
							<Button
								type="button"
								size="xs"
								variant="ghost"
								onClick={() => setConfirmingDelete(true)}
							>
								Delete
							</Button>
						</>
					)}
				</div>
			) : null}
		</>
	);
}
