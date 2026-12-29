import { errorMessage } from "../lib/orpc-error";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	readOfficeFile,
	type OfficeFileContent,
	type OfficeFileFormat,
} from "@tedix/api-contract/utils/office-file-read";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatOutputLinkContext } from "@/components/chat-markdown-links";
import {
	editableCopyContent,
	editableCopyKind,
	editableCopyTitle,
} from "@/lib/office-file-copy";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import {
	DocumentPreview,
	SheetPreview,
	SlidesPreview,
} from "./office-file-preview-formats";

type Loaded =
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "ready"; content: OfficeFileContent };

const KIND_LABEL = {
	sheet: "sheet",
	document: "doc",
	presentation: "slides",
} as const;

/**
 * A read-only look at an uploaded spreadsheet, Word document or slide deck,
 * read in the browser from the file itself, with a button that turns it into
 * an editable Tedix sheet, doc or slides file.
 */
export function OfficeFilePreview({
	workspaceId,
	resourceId,
	url,
	filename,
	format,
	allowEditableCopy = true,
}: {
	workspaceId: string;
	resourceId: string;
	url: string;
	filename: string;
	format: OfficeFileFormat;
	allowEditableCopy?: boolean;
}) {
	const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
	// The signed link rotates while the file stays the same; read it once.
	const latestUrl = useRef(url);
	latestUrl.current = url;
	useEffect(() => {
		let cancelled = false;
		setLoaded({ status: "loading" });
		void (async () => {
			try {
				const response = await fetch(latestUrl.current);
				if (!response.ok) throw new Error("The file could not be downloaded.");
				const content = await readOfficeFile(
					new Uint8Array(await response.arrayBuffer()),
					format,
					{ forEditableCopy: allowEditableCopy },
				);
				if (!cancelled) setLoaded({ status: "ready", content });
			} catch (error) {
				if (!cancelled)
					setLoaded({
						status: "error",
						message:
							error instanceof Error
								? errorMessage(error, "The file could not be read.")
								: "The file could not be read.",
					});
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [workspaceId, resourceId, format, allowEditableCopy]);

	if (loaded.status === "loading")
		return (
			<Text as="p" role="body" tone="secondary">
				Reading file…
			</Text>
		);
	if (loaded.status === "error")
		return (
			<Text as="p" role="body">
				{loaded.message} Download it to open it.
			</Text>
		);
	const { content } = loaded;
	return (
		<div className="grid min-w-0 gap-3" data-office-preview={content.kind}>
			{allowEditableCopy ? (
				<EditableCopy
					workspaceId={workspaceId}
					filename={filename}
					content={content}
				/>
			) : null}
			{content.kind === "sheet" ? (
				<SheetPreview content={content} />
			) : content.kind === "document" ? (
				<DocumentPreview content={content} />
			) : (
				<SlidesPreview content={content} />
			)}
			{content.truncated && (
				<Text as="p" role="caption" tone="secondary">
					This file is larger than Tedix reads at once, so only its start is
					shown.
				</Text>
			)}
		</div>
	);
}

function EditableCopy({
	workspaceId,
	filename,
	content,
}: {
	workspaceId: string;
	filename: string;
	content: OfficeFileContent;
}) {
	const queryClient = useQueryClient();
	const links = useContext(ChatOutputLinkContext);
	const kind = editableCopyKind(content);
	const copyNoticeId = useId();
	const create = useMutation(
		osQuery.osWorkspaces.outputs.create.mutationOptions(),
	);
	const install = useMutation(
		osQuery.osWorkspaces.gadgets.installOutputEditor.mutationOptions(),
	);
	const [createdId, setCreatedId] = useState<string | null>(null);
	const isWord = content.kind === "document";
	const isPowerPoint = content.kind === "slides";
	const pending = create.isPending || install.isPending;
	const makeCopy = async () => {
		const { output } = await create.mutateAsync({
			kind,
			title: editableCopyTitle(filename),
			workspaceId,
			content: editableCopyContent(content),
		});
		setCreatedId(output.id);
		const { gadget } = await install.mutateAsync({
			workspaceId,
			outputId: output.id,
			kind,
		});
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
			queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			}),
		]);
		if (links.openEditor) links.openEditor(gadget.id);
		else links.openOutput?.(output.id);
	};
	const error = create.error ?? install.error;
	return (
		<div className="flex flex-wrap items-center gap-2">
			{(isWord || isPowerPoint) && (
				<Text
					as="p"
					id={copyNoticeId}
					className="basis-full"
					role="body"
					tone="warning"
				>
					{isWord
						? "The copy does not keep the original layout, headers and footers, or formatting such as fonts and table styles."
						: "The copy does not keep the original slide layout, text formatting, charts, or animations."}
					{content.omittedPictures && " Some pictures could not be copied."}
					{content.truncated && " Only the start of this file can be copied."}
				</Text>
			)}
			<Button
				size="sm"
				variant="secondary"
				disabled={pending}
				aria-describedby={isWord || isPowerPoint ? copyNoticeId : undefined}
				onClick={() => void makeCopy().catch(() => undefined)}
			>
				{pending ? "Making a copy…" : "Make an editable copy"}
			</Button>
			<Text as="span" role="caption" tone={error ? "error" : "secondary"}>
				{error
					? `The copy could not be made. ${errorMessage(error, "Try again.")}`
					: createdId && !pending
						? `Saved as a Tedix ${KIND_LABEL[kind]} in this workspace.`
						: `Saves a Tedix ${KIND_LABEL[kind]} you can edit. The upload stays as it is.`}
			</Text>
		</div>
	);
}
