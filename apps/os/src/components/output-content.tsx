import "./output-views.css";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { ReactNode } from "react";
import { DeckReadView } from "@/components/deck-read-view";
import { RichDocumentView } from "@/components/document-read-view";
import { FileOutputView } from "@/components/file-output-view";
import { WorkbookView } from "@/components/sheet-read-view";
import { VideoOutputView } from "@/components/video-output-view";
import type { StagedOutputMarks } from "@/lib/staged-output-diff";

type DocumentFile = NonNullable<
	Extract<OsOutputContent, { kind: "document" }>["file"]
>;

export function OutputContentView({
	content,
	onEdit,
	renderFile,
	allowFileEmbeds = !renderFile,
	stagedMarks,
}: {
	content: OsOutputContent;
	/** Opens the editor; the deck view binds it to the E key. */
	onEdit?: () => void;
	/**
	 * Shows a document's uploaded file. The default reads it through the
	 * workspace; a share page reads it through its link instead.
	 */
	renderFile?: (file: DocumentFile) => ReactNode;
	allowFileEmbeds?: boolean;
	stagedMarks?: StagedOutputMarks;
}) {
	switch (content.kind) {
		case "document":
			return (
				<>
					{content.file ? (
						renderFile ? (
							renderFile(content.file)
						) : allowFileEmbeds ? (
							<FileOutputView {...content.file} />
						) : (
							<p>Workspace file</p>
						)
					) : null}
					<RichDocumentView
						content={content}
						onEdit={onEdit}
						allowFileEmbeds={allowFileEmbeds}
						changedBlocks={stagedMarks?.blocks}
					/>
				</>
			);
		case "sheet":
			return (
				<WorkbookView content={content} changedCells={stagedMarks?.cells} />
			);
		case "presentation":
			return (
				<DeckReadView
					content={content}
					onEdit={onEdit}
					changedSlides={stagedMarks?.slides}
				/>
			);
		case "video":
			return <VideoOutputView content={content} />;
	}
}
