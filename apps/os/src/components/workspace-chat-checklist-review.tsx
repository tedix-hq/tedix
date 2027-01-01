import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import type { WorkspaceChatAttachment } from "@tedix/api-contract/schemas/workspace-files";
import {
	blocksFromRichText,
	markdownDocument,
} from "@tedix/api-contract/utils/os-document";
import { ChatImagePreview } from "@/components/chat-image-preview";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { IMAGE_MIME_TYPES } from "@/components/workspace-file-preview";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { sendKeys } from "@/lib/send-key";
import { germanCopy } from "@/shared/os-copy-de";

export function WorkspaceChatChecklistReview({
	workspaceId,
	file,
	reply,
}: {
	workspaceId: string;
	file: WorkspaceChatAttachment;
	reply: string;
}) {
	const initialRows = useMemo(
		() =>
			blocksFromRichText(markdownDocument(reply)).flatMap((block) =>
				block.type === "checklist" ? block.items : [],
			),
		[reply],
	);
	const reference = { workspaceId, resourceId: file.outputId };
	const hasChecklist =
		initialRows.length > 0 &&
		initialRows.length <= 200 &&
		initialRows.every(({ text }) => text.trim() && text.length <= 20_000);
	const { data } = useQuery({
		...osQuery.osWorkspaces.resources.get.queryOptions({ input: reference }),
		enabled: hasChecklist,
		retry: false,
		staleTime: Infinity,
	});
	const resource = data?.resource;
	const mimeType = resource?.metadata.mimeType;
	const [open, setOpen] = useState(false);
	const [rows, setRows] = useState(initialRows);
	const [sends] = useState(sendKeys);
	const submitting = useRef(false);
	const client = useQueryClient();
	const navigate = useNavigate();
	const create = useMutation(
		osQuery.osWorkspaces.outputs.create.mutationOptions(),
	);
	if (
		!hasChecklist ||
		resource?.resourceType !== "file" ||
		typeof mimeType !== "string" ||
		!IMAGE_MIME_TYPES.includes(mimeType)
	)
		return null;

	const canSave = rows.every(({ text }) => text.trim());
	const updateRow = (index: number, change: Partial<(typeof rows)[number]>) =>
		setRows((previous) =>
			previous.map((item, at) =>
				at === index ? { ...item, ...change } : item,
			),
		);
	const title = germanCopy("Photo checklist", "Foto-Checkliste");
	const save = async () => {
		if (submitting.current || !canSave) return;
		submitting.current = true;
		try {
			const { output } = await create.mutateAsync(
				sends.keyed({
					workspaceId,
					kind: "document",
					title,
					content: {
						kind: "document",
						parseMarkdown: false,
						richText: {
							type: "doc",
							content: [
								{
									type: "taskList",
									content: rows.map(({ checked, text }) => ({
										type: "taskItem",
										attrs: { checked },
										content: [
											{
												type: "paragraph",
												content: [{ type: "text", text }],
											},
										],
									})),
								},
								{
									type: "workspaceFile",
									attrs: { workspaceId, resourceId: file.outputId },
								},
							],
						},
					},
				}),
			);
			void client.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			sends.saved();
			setOpen(false);
			void navigate({
				to: "/outputs/$outputId",
				params: { outputId: output.id },
			});
		} catch {
			// Keep the edits and request key available for a retry.
		} finally {
			submitting.current = false;
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (submitting.current) return;
				if (next) {
					setRows(initialRows);
					create.reset();
				}
				setOpen(next);
			}}
		>
			<DialogTrigger render={<Button size="sm" variant="secondary" />}>
				{germanCopy("Review checklist", "Checkliste prüfen")}
			</DialogTrigger>
			<DialogContent size="xl" showCloseButton={!create.isPending}>
				<DialogHeader>
					<DialogTitle>
						{germanCopy("Review checklist", "Checkliste prüfen")}
					</DialogTitle>
					<DialogDescription>
						{germanCopy(
							"Compare the rows with the photo. Saving creates a Doc linked to the original file.",
							"Vergleiche die Zeilen mit dem Foto. Beim Speichern entsteht ein Dokument mit einem Link zur Originaldatei.",
						)}
					</DialogDescription>
				</DialogHeader>
				<DialogBody className="grid gap-4 sm:grid-cols-2">
					<figure className="m-0 min-w-0">
						<ChatImagePreview
							workspaceId={workspaceId}
							outputId={file.outputId}
							title={file.title}
						/>
						<Text as="figcaption" role="caption" className="wrap-anywhere">
							{file.title}
						</Text>
					</figure>
					<ol className="m-0 grid min-w-0 content-start gap-2 p-0">
						{rows.map((row, index) => (
							<li key={index} className="flex min-w-0 items-center gap-2">
								<Checkbox
									aria-label={germanCopy(
										`Mark row ${index + 1} complete`,
										`Zeile ${index + 1} abhaken`,
									)}
									checked={row.checked}
									disabled={create.isPending}
									onCheckedChange={(checked) => updateRow(index, { checked })}
								/>
								<Input
									aria-label={germanCopy(
										`Checklist row ${index + 1}`,
										`Checklisten-Zeile ${index + 1}`,
									)}
									value={row.text}
									maxLength={20_000}
									disabled={create.isPending}
									onChange={(event) =>
										updateRow(index, { text: event.currentTarget.value })
									}
								/>
							</li>
						))}
					</ol>
				</DialogBody>
				{create.isError && (
					<p role="alert">
						{germanCopy(
							"The checklist could not be saved. Try again.",
							"Die Checkliste konnte nicht gespeichert werden. Versuche es erneut.",
						)}
					</p>
				)}
				<DialogFooter>
					<Button
						onClick={() => void save()}
						disabled={create.isPending || !canSave}
					>
						{create.isPending
							? germanCopy("Saving…", "Wird gespeichert…")
							: germanCopy("Save as Doc", "Als Dokument speichern")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
