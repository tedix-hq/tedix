import { osLocale } from "../lib/format";
import { errorMessage } from "../lib/orpc-error";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	readOfficeFile,
	type OfficeFileContent,
} from "@tedix/api-contract/utils/office-file-read";
import type { OfficeFileFormat } from "@tedix/api-contract/utils/office-file-format";
import type { SheetSourceLocator } from "@tedix/api-contract/schemas/os-sheet-source";
import { Text } from "@/components/kumo/text";
import {
	readOfficeCopySource,
	prepareOfficeCopy,
	type TrackedCopy,
} from "@tedix/document-model/prepare-file-copy";
import { officeFileText } from "@tedix/api-contract/utils/workspace-file-text";
import { TextPassagePreview } from "./text-file-preview";
import { EditableFileCopy } from "./editable-file-copy";
import {
	DocumentPreview,
	SheetPreview,
	SlidesPreview,
} from "./office-file-preview-formats";

type Loaded =
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "ready"; content: OfficeFileContent; tracked?: TrackedCopy };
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
	allowEditableCopy,
	sourceLocator,
}: {
	workspaceId: string;
	resourceId: string;
	url: string;
	filename: string;
	format: OfficeFileFormat;
	allowEditableCopy: boolean;
	sourceLocator?: Extract<SheetSourceLocator, { kind: "text" | "workbook" }>;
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
				const bytes = new Uint8Array(await response.arrayBuffer());
				const result =
					sourceLocator?.kind === "text"
						? { content: await readOfficeFile(bytes, format) }
						: await readOfficeCopySource(bytes, format, allowEditableCopy);
				if (!cancelled) setLoaded({ status: "ready", ...result });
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
	}, [workspaceId, resourceId, format, allowEditableCopy, sourceLocator?.kind]);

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
	const { content, tracked } = loaded;
	if (sourceLocator?.kind === "text")
		return (
			<TextPassagePreview
				text={officeFileText(content)}
				locator={sourceLocator}
			/>
		);
	const revisions =
		allowEditableCopy && content.kind === "document"
			? content.wordRevisions
			: undefined;
	if (revisions === "requiresWord" || (revisions && !tracked)) {
		return (
			<Text as="p" role="body" tone="warning">
				Tedix can’t keep all the tracked changes in this file. Download the
				original to review the changes in Word. To make an editable Tedix copy,
				resolve the changes in Word and upload a new file.
			</Text>
		);
	}
	return (
		<div className="grid min-w-0 gap-3" data-office-preview={content.kind}>
			{content.kind === "document" && revisions && (
				<>
					<Text as="h2" role="section" weight="semibold">
						Review tracked changes
					</Text>
					<div className="grid min-w-0 gap-4 md:grid-cols-2">
						<section
							aria-label="Previous text"
							className="grid min-w-0 content-start gap-2"
						>
							<Text as="h3" role="label" weight="semibold">
								Previous text
							</Text>
							<DocumentPreview blocks={revisions.previousBlocks} />
						</section>
						<section
							aria-label="Proposed text"
							className="grid min-w-0 content-start gap-2"
						>
							<Text as="h3" role="label" weight="semibold">
								Proposed text
							</Text>
							<DocumentPreview blocks={content.blocks} />
						</section>
					</div>
				</>
			)}
			{allowEditableCopy && (
				<EditableCopy
					workspaceId={workspaceId}
					resourceId={resourceId}
					filename={filename}
					content={content}
					tracked={tracked}
				/>
			)}
			{!allowEditableCopy &&
				content.chartWarnings?.map((warning) => (
					<Text key={warning} as="p" role="body" tone="warning">
						{warning}
					</Text>
				))}
			{content.kind === "sheet" ? (
				<SheetPreview
					content={content}
					sourceLocator={
						sourceLocator?.kind === "workbook" ? sourceLocator : undefined
					}
				/>
			) : content.kind === "document" ? (
				!revisions && <DocumentPreview blocks={content.blocks} />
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
	resourceId,
	filename,
	content,
	tracked,
}: {
	workspaceId: string;
	resourceId: string;
	filename: string;
	content: OfficeFileContent;
	tracked: TrackedCopy | undefined;
}) {
	const copy = useMemo(
		() => prepareOfficeCopy(filename, content, tracked, osLocale()),
		[filename, content, tracked],
	);
	return (
		<EditableFileCopy
			workspaceId={workspaceId}
			resourceId={resourceId}
			title={copy.title}
			kind={copy.kind}
			changes={copy.changes}
			notes={copy.notes}
			prepare={copy.contentForCopy}
		/>
	);
}
