import { useContext, useId, useRef, useState } from "react";
import {
	type QueryClient,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsOutputContentInput } from "@tedix/api-contract/schemas/os-output-content";
import type {
	ImportedExcelComment,
	ImportedWordComment,
} from "@tedix/api-contract/schemas/os-output-comments";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatOutputLinkContext } from "@/components/chat-markdown-links";
import { osApi } from "@/lib/api";
import { sendKeys } from "@/lib/send-key";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	canvasOutputsQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";

const KIND_LABEL = {
	sheet: "sheet",
	document: "doc",
	presentation: "presentation",
} as const;

type PreparedCopy = {
	content: OsOutputContentInput;
	comments?: ImportedWordComment[];
	excelComments?: ImportedExcelComment[];
};

/** Put a copy in the folder of the upload it was made from. */
async function placeBesideUpload(
	queryClient: QueryClient,
	workspaceId: string,
	resourceId: string,
	outputId: string,
) {
	const [resources, outputs] = await Promise.all([
		queryClient.fetchQuery(workspaceResourcesQueryOptions(workspaceId)),
		queryClient.fetchQuery(canvasOutputsQueryOptions(workspaceId)),
	]);
	const uploadId = resources.items.find(
		({ id }) => id === resourceId,
	)?.providerResourceId;
	const folderPath = outputs.items.find(
		({ id }) => id === uploadId,
	)?.folderPath;
	if (folderPath)
		await osApi.osWorkspaces.outputs.setFolder({ outputId, folderPath });
}

export function EditableFileCopy({
	workspaceId,
	resourceId,
	title,
	kind,
	changes = [],
	notes = [],
	prepare,
}: {
	workspaceId: string;
	/** The uploaded file the copy is made from. */
	resourceId: string;
	title: string;
	kind: keyof typeof KIND_LABEL;
	/** What the copy leaves out or changes, one sentence each. */
	changes?: string[];
	/** What else helps to know before making it. */
	notes?: string[];
	prepare: () => PreparedCopy | Promise<PreparedCopy>;
}) {
	const queryClient = useQueryClient();
	const links = useContext(ChatOutputLinkContext);
	const noticeId = useId();
	const hasNotice = changes.length > 0 || notes.length > 0;
	const create = useMutation(
		osQuery.osWorkspaces.outputs.create.mutationOptions(),
	);
	const install = useMutation(
		osQuery.osWorkspaces.gadgets.installOutputEditor.mutationOptions(),
	);
	const createdId = useRef<string>(undefined);
	const [sends] = useState(sendKeys);
	const copy = useMutation({
		mutationFn: async () => {
			// If opening the editor fails, retry with the copy we already saved.
			let outputId = createdId.current;
			if (!outputId) {
				const { content, comments, excelComments } = await prepare();
				const { output } = await create.mutateAsync(
					sends.keyed({
						kind,
						title,
						workspaceId,
						content,
						...(comments?.length ? { importedWordComments: comments } : {}),
						...(excelComments?.length
							? { importedExcelComments: excelComments }
							: {}),
					}),
				);
				outputId = output.id;
				createdId.current = outputId;
				// The copy is saved either way; without its folder it stands first.
				await placeBesideUpload(
					queryClient,
					workspaceId,
					resourceId,
					outputId,
				).catch(() => {});
				void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			}
			const { gadget } = await install.mutateAsync({
				workspaceId,
				outputId,
				kind,
			});
			// Installation creates the editor's file binding. Refresh it before opening the app.
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
				queryClient.invalidateQueries({
					queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
				}),
			]);
			return { gadgetId: gadget.id, outputId };
		},
		onSuccess: ({ gadgetId, outputId }) => {
			if (links.openEditor) links.openEditor(gadgetId);
			else links.openOutput?.(outputId);
		},
	});
	return (
		<div className="flex flex-wrap items-center gap-2">
			{hasNotice && (
				<div id={noticeId} className="grid basis-full gap-2">
					{changes.length > 0 && (
						<div className="grid gap-1">
							<Text as="p" role="label" weight="semibold" tone="warning">
								What the copy leaves out or changes
							</Text>
							<ul className="m-0 grid list-disc gap-1 pl-5">
								{changes.map((change) => (
									<li key={change}>
										<Text as="span" role="body" tone="warning">
											{change}
										</Text>
									</li>
								))}
							</ul>
						</div>
					)}
					{notes.map((note) => (
						<Text key={note} as="p" role="body" tone="secondary">
							{note}
						</Text>
					))}
				</div>
			)}
			<Button
				size="sm"
				variant="secondary"
				disabled={copy.isPending || copy.isSuccess}
				aria-describedby={hasNotice ? noticeId : undefined}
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
