import { useContext, useId, useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsOutputContentInput } from "@tedix/api-contract/schemas/os-output-content";
import type { ImportedWordComment } from "@tedix/api-contract/schemas/os-output-comments";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatOutputLinkContext } from "@/components/chat-markdown-links";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";

const KIND_LABEL = {
	sheet: "sheet",
	document: "doc",
	presentation: "presentation",
} as const;

export function EditableFileCopy({
	workspaceId,
	title,
	kind,
	notice,
	prepare,
}: {
	workspaceId: string;
	title: string;
	kind: keyof typeof KIND_LABEL;
	notice?: string;
	prepare: () =>
		| { content: OsOutputContentInput; comments?: ImportedWordComment[] }
		| Promise<{
				content: OsOutputContentInput;
				comments?: ImportedWordComment[];
		  }>;
}) {
	const queryClient = useQueryClient();
	const links = useContext(ChatOutputLinkContext);
	const noticeId = useId();
	const create = useMutation(
		osQuery.osWorkspaces.outputs.create.mutationOptions(),
	);
	const install = useMutation(
		osQuery.osWorkspaces.gadgets.installOutputEditor.mutationOptions(),
	);
	const createdId = useRef<string>(undefined);
	const copy = useMutation({
		mutationFn: async () => {
			// If opening the editor fails, retry with the copy we already saved.
			let outputId = createdId.current;
			if (!outputId) {
				const { content, comments } = await prepare();
				const { output } = await create.mutateAsync({
					kind,
					title,
					workspaceId,
					content,
					...(comments?.length ? { importedWordComments: comments } : {}),
				});
				outputId = output.id;
				createdId.current = outputId;
				void Promise.all([
					queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
					queryClient.invalidateQueries({
						queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
					}),
				]);
			}
			const { gadget } = await install.mutateAsync({
				workspaceId,
				outputId,
				kind,
			});
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
			return { gadgetId: gadget.id, outputId };
		},
		onSuccess: ({ gadgetId, outputId }) => {
			if (links.openEditor) links.openEditor(gadgetId);
			else links.openOutput?.(outputId);
		},
	});
	return (
		<div className="flex flex-wrap items-center gap-2">
			{notice && (
				<Text
					as="p"
					id={noticeId}
					className="basis-full"
					role="body"
					tone="warning"
				>
					{notice}
				</Text>
			)}
			<Button
				size="sm"
				variant="secondary"
				disabled={copy.isPending || copy.isSuccess}
				aria-describedby={notice ? noticeId : undefined}
				onClick={() => copy.mutate()}
			>
				{copy.isPending
					? "Making a copy…"
					: copy.isError && createdId.current
						? "Open the editable copy"
						: "Make an editable copy"}
			</Button>
			<Text
				as="span"
				role="caption"
				tone={copy.isError ? "error" : "secondary"}
			>
				{copy.isError
					? `${createdId.current ? "The copy was saved but could not be opened." : "The copy could not be made."} ${errorMessage(copy.error, "Try again.")}`
					: copy.isSuccess
						? `Saved as a Tedix ${KIND_LABEL[kind]} in this workspace.`
						: `Saves a Tedix ${KIND_LABEL[kind]} you can edit. The upload stays as it is.`}
			</Text>
		</div>
	);
}
