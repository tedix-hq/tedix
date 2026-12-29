import { errorMessage } from "../lib/orpc-error";
import { formatCount, formatNameList } from "../lib/format";
import type { ImportedWordComment } from "@tedix/api-contract/schemas/os-output-comments";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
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
	presentation: "presentation",
} as const;

function copyNotice(content: OfficeFileContent, importedComments: number) {
	const loss = content.copyLosses ?? {};
	const messages: string[] = [];
	const count = (n: number | undefined, label: string) =>
		n ? `${formatCount(n)} ${label}${n === 1 ? "" : "s"}` : "";
	const list = (...items: string[]) => formatNameList(items.filter(Boolean));
	const edits = list(
		count(loss.insertions, "insertion"),
		count(loss.deletions, "deletion"),
	);
	if (edits)
		messages.push(
			`Review tracked changes in Word first. The copy applies ${edits} without marking them.`,
		);
	const omitted = list(
		count(Math.max(0, (loss.comments ?? 0) - importedComments), "comment"),
		count(loss.endnotes, "endnote"),
		count(loss.headers, "header"),
		count(loss.footers, "footer"),
		count(loss.charts, "chart"),
		count(loss.pictures, "picture"),
		count(loss.backgrounds, "slide background"),
	);
	if (omitted) messages.push(`The copy leaves out ${omitted}.`);
	if (
		content.format === "xlsx" &&
		content.sheets.some((sheet) =>
			sheet.cellFormats?.some(
				({ format }) =>
					format.numberFormat === "date" || format.numberFormat === "datetime",
			),
		)
	)
		messages.push(
			"Dates stay usable in formulas, but their display format may change.",
		);
	if (
		content.kind === "document" &&
		content.blocks.some((block) =>
			block.type === "table"
				? !!block.footnoteCells?.length
				: block.parts?.some((part) => part.type === "footnote"),
		)
	)
		messages.push(
			"Footnotes appear inline in the copy and as footnotes in Word exports.",
		);
	if (loss.mergedRanges)
		messages.push(
			`The copy separates cells in ${count(loss.mergedRanges, "merged range")}.`,
		);
	if (loss.listItems)
		messages.push(
			`Numbering or bullets may change or become text for ${count(loss.listItems, "list item")}.`,
		);
	if (
		content.kind === "slides" &&
		content.slides.some((slide) => slide.tables?.length)
	)
		messages.push("Tables within Slides’ limits stay editable.");
	if (loss.tables)
		messages.push(`The copy turns ${count(loss.tables, "table")} into text.`);
	if (loss.animations)
		messages.push(`Animations are lost on ${count(loss.animations, "slide")}.`);
	if (content.format === "docx") {
		if (importedComments)
			messages.push(
				`The copy imports ${count(importedComments, "open comment")}.`,
			);
		messages.push(
			"Comments aren’t included in Word exports. Layout, fonts and table styles may change.",
		);
	}
	if (content.format === "pptx")
		messages.push(
			"Theme colors, the original slide layout and text formatting may change.",
		);
	if (content.truncated)
		messages.push("Only the start of this file can be copied.");
	messages.push(...(content.chartWarnings ?? []));
	return messages.join(" ");
}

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
			{!allowEditableCopy &&
				content.chartWarnings?.map((warning) => (
					<Text key={warning} as="p" role="body" tone="warning">
						{warning}
					</Text>
				))}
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
	const wordCopy = useMemo(() => {
		if (content.format !== "docx") return undefined;
		const comments: ImportedWordComment[] = [];
		const body = editableCopyContent(content, comments);
		return { body, comments };
	}, [content]);
	const notice = copyNotice(content, wordCopy?.comments.length ?? 0);
	const pending = create.isPending || install.isPending;
	const makeCopy = async () => {
		const importedWordComments = wordCopy?.comments;
		const { output } = await create.mutateAsync({
			kind,
			title: editableCopyTitle(filename),
			workspaceId,
			content: wordCopy?.body ?? editableCopyContent(content),
			...(importedWordComments?.length ? { importedWordComments } : {}),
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
			{notice && (
				<Text
					as="p"
					id={copyNoticeId}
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
				disabled={pending}
				aria-describedby={notice ? copyNoticeId : undefined}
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
